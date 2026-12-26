import { UpstreamPreDispatchError } from "@gateway/contracts";
import { assertSafeRelativePath, sanitizeProviderHeaders } from "@gateway/ai";
import {
  authenticatesWithKey,
  joinProviderUrl,
  sendProbe,
  type ChannelProbeInput,
} from "./probe-http.ts";
import { resolveChannelProvider } from "./resolve.ts";

export type UpstreamBalanceItem = {
  readonly currency: string;
  readonly total: string;
  readonly granted?: string | undefined;
  readonly topped_up?: string | undefined;
};

export type UpstreamBalanceSnapshot = {
  readonly status: "ok" | "unsupported" | "error";
  readonly balances: readonly UpstreamBalanceItem[];
  readonly currency: string | null;
  readonly balance: string | null;
  readonly checked_at: string;
  readonly error_message?: string | null | undefined;
  readonly raw_detail?: Record<string, unknown> | undefined;
};

type BalanceAdapterFormat = "deepseek" | "openrouter" | "moonshot" | "siliconflow" | "oneapi";

type BalanceProbeDescriptor = {
  readonly path: string;
  readonly format: BalanceAdapterFormat;
  readonly originRelative: boolean;
  readonly defaultCurrency: string;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
};

const BUILTIN_BALANCE_ADAPTERS: Readonly<Record<string, BalanceProbeDescriptor>> = {
  deepseek: {
    path: "/user/balance",
    format: "deepseek",
    originRelative: true,
    defaultCurrency: "CNY",
  },
  openrouter: {
    path: "/api/v1/credits",
    format: "openrouter",
    originRelative: false,
    defaultCurrency: "USD",
  },
  moonshot: {
    path: "/v1/users/me/balance",
    format: "moonshot",
    originRelative: false,
    defaultCurrency: "CNY",
  },
  siliconflow: {
    path: "/v1/user/info",
    format: "siliconflow",
    originRelative: false,
    defaultCurrency: "CNY",
  },
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function asAmountString(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return trimmed;
  }
  return null;
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeCurrency(value: unknown, fallback: string): string {
  if (typeof value === "string") {
    const upper = value.trim().toUpperCase();
    if (/^[A-Z]{3,8}$/.test(upper)) return upper;
  }
  return fallback;
}

function resolveBalanceDescriptor(
  presetKey: string,
  routingPolicy?: Record<string, unknown>,
): BalanceProbeDescriptor | null {
  const custom = asRecord(routingPolicy?.balance_probe);
  if (custom) {
    let path = "/api/user/self";
    if (custom.path !== undefined && custom.path !== null) {
      if (typeof custom.path !== "string" || hasAsciiControlChar(custom.path)) {
        throw new UpstreamPreDispatchError("unsafe_upstream", "Unsafe balance probe path");
      }
      const trimmedPath = custom.path.trim();
      if (trimmedPath.length > 0) {
        try {
          path = assertSafeRelativePath(trimmedPath);
        } catch (error) {
          throw new UpstreamPreDispatchError(
            "unsafe_upstream",
            error instanceof Error ? error.message : "Unsafe balance probe path",
            error,
          );
        }
      }
    }
    const rawFormat = typeof custom.format === "string" ? custom.format.trim().toLowerCase() : "";
    const format: BalanceAdapterFormat =
      rawFormat === "deepseek" ||
      rawFormat === "openrouter" ||
      rawFormat === "moonshot" ||
      rawFormat === "siliconflow" ||
      rawFormat === "oneapi"
        ? rawFormat
        : "oneapi";
    const defaultCurrency = normalizeCurrency(custom.currency, "USD");
    const rawExtraHeaders: Record<string, string> = {};
    if (custom.user_id !== undefined && custom.user_id !== null) {
      if (typeof custom.user_id !== "string" || hasAsciiControlChar(custom.user_id)) {
        throw new UpstreamPreDispatchError("unsafe_upstream", "Unsafe balance probe user_id");
      }
      const trimmedUserId = custom.user_id.trim();
      if (trimmedUserId.length > 0) {
        rawExtraHeaders["New-Api-User"] = trimmedUserId;
      }
    }
    const extraHeaders = sanitizeProviderHeaders(rawExtraHeaders);
    return {
      path,
      format,
      originRelative: custom.origin_relative === true,
      defaultCurrency,
      ...(Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
    };
  }
  return BUILTIN_BALANCE_ADAPTERS[presetKey.trim().toLowerCase()] ?? null;
}

function parseBalancePayload(
  format: BalanceAdapterFormat,
  payload: unknown,
  defaultCurrency: string,
): UpstreamBalanceItem[] | null {
  const root = asRecord(payload);
  if (!root) return null;

  if (format === "deepseek") {
    const infos = Array.isArray(root.balance_infos) ? root.balance_infos : null;
    if (!infos) return null;
    const out: UpstreamBalanceItem[] = [];
    for (const item of infos) {
      const rec = asRecord(item);
      if (!rec) continue;
      const total = asAmountString(rec.total_balance);
      if (total === null) continue;
      const granted = asAmountString(rec.granted_balance);
      const toppedUp = asAmountString(rec.topped_up_balance);
      out.push({
        currency: normalizeCurrency(rec.currency, defaultCurrency),
        total,
        ...(granted !== null ? { granted } : {}),
        ...(toppedUp !== null ? { topped_up: toppedUp } : {}),
      });
    }
    return out;
  }

  if (format === "openrouter") {
    const data = asRecord(root.data) ?? root;
    const totalCredits = asFiniteNumber(data.total_credits);
    const totalUsage =
      data.total_usage === undefined || data.total_usage === null
        ? 0
        : asFiniteNumber(data.total_usage);
    if (totalCredits === null || totalUsage === null) return null;
    const remaining = Math.max(0, totalCredits - totalUsage);
    return [
      {
        currency: defaultCurrency,
        total: remaining.toFixed(6).replace(/\.?0+$/, "") || "0",
        topped_up: String(totalCredits),
      },
    ];
  }

  if (format === "moonshot") {
    const data = asRecord(root.data) ?? root;
    const avail = asAmountString(data.available_balance);
    if (avail === null) return null;
    const voucher = asAmountString(data.voucher_balance);
    const cash = asAmountString(data.cash_balance);
    return [
      {
        currency: defaultCurrency,
        total: avail,
        ...(voucher !== null ? { granted: voucher } : {}),
        ...(cash !== null ? { topped_up: cash } : {}),
      },
    ];
  }

  if (format === "siliconflow") {
    const data = asRecord(root.data) ?? root;
    const total = asAmountString(data.totalBalance ?? data.balance);
    if (total === null) return null;
    const granted = asAmountString(data.balance);
    const chargeBalance = asAmountString(data.chargeBalance);
    return [
      {
        currency: defaultCurrency,
        total,
        ...(granted !== null ? { granted } : {}),
        ...(chargeBalance !== null ? { topped_up: chargeBalance } : {}),
      },
    ];
  }

  const data = asRecord(root.data) ?? root;
  const directBalance = asAmountString(data.balance ?? data.available_balance);
  if (directBalance !== null) {
    return [{ currency: normalizeCurrency(data.currency, defaultCurrency), total: directBalance }];
  }
  const quota = asFiniteNumber(data.quota);
  if (quota !== null) {
    const divisor =
      data.quota_per_unit === undefined || data.quota_per_unit === null
        ? 500_000
        : asFiniteNumber(data.quota_per_unit);
    const safeDivisor = divisor !== null && divisor > 0 ? divisor : 500_000;
    const usd = quota / safeDivisor;
    return [
      {
        currency: normalizeCurrency(data.currency, defaultCurrency),
        total: usd.toFixed(6).replace(/\.?0+$/, "") || "0",
      },
    ];
  }
  return null;
}

function snapshot(status: UpstreamBalanceSnapshot["status"]): UpstreamBalanceSnapshot {
  const checked_at = new Date().toISOString();
  return { status, balances: [], currency: null, balance: null, checked_at };
}

export async function fetchProviderBalance(
  input: ChannelProbeInput,
): Promise<UpstreamBalanceSnapshot> {
  const resolved = resolveChannelProvider(input.providerPreset, {
    base_url: input.baseUrl,
    routing_policy: input.routingPolicy,
  });
  if (!resolved) return snapshot("unsupported");
  const descriptor = resolveBalanceDescriptor(resolved.preset.key, input.routingPolicy);
  if (!descriptor) return snapshot("unsupported");
  const { config } = resolved.provider;
  if (!authenticatesWithKey(config.auth)) return snapshot("unsupported");
  const { payload, error } = await sendProbe(input, {
    url: joinProviderUrl(resolved.baseUrl, descriptor.path, descriptor.originRelative),
    method: "GET",
    headers: {
      accept: "application/json",
      ...sanitizeProviderHeaders({ ...config.extra_headers, ...descriptor.extraHeaders }),
    },
    auth: config.auth,
  });
  if (error) return { ...snapshot("error"), error_message: error.message.slice(0, 500) };
  const balances = parseBalancePayload(descriptor.format, payload, descriptor.defaultCurrency);
  if (!balances)
    return { ...snapshot("error"), error_message: "Unable to parse upstream balance response" };
  const primary = balances[0];
  const detail = asRecord(payload);
  return {
    ...snapshot("ok"),
    balances,
    currency: primary?.currency ?? null,
    balance: primary?.total ?? null,
    ...(detail ? { raw_detail: detail } : {}),
  };
}
