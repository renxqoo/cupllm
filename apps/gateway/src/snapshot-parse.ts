import { operations as ALL_OPERATIONS, type Operation } from "@gateway/ai/values";
import type { FallbackSubsidyPolicy } from "@gateway/db";
import {
  BILLING_POLICY_RANGES,
  type IntegerSettingRange,
  isWithinSettingRange,
  parseJsonField,
  type BillingPolicyIntegerKey,
  NEW_DEBT_LIMIT_USD_ATOMS,
  RESERVATION_MODES,
  type ReservationMode,
} from "@gateway/kernel";
import type { OverdraftSettings, PlatformSettings } from "./snapshot-types.ts";

export { parseJsonField };

export type ParsedFallbackSubsidyPolicy = {
  readonly enabled: boolean;
  readonly maxSubsidyPerRequestAtoms: bigint;
  readonly maxSubsidyPerHourAtoms: bigint;
};

const VALID_OPERATIONS = new Set<string>(ALL_OPERATIONS);

export function parseBigIntSetting(raw: unknown, fallback: bigint, min = 0n): bigint {
  const val = typeof raw === "string" ? raw.trim() : raw;
  if (typeof val === "bigint") return val >= min ? val : fallback;
  if (typeof val === "number" && Number.isInteger(val)) {
    const out = BigInt(val);
    return out >= min ? out : fallback;
  }
  if (typeof val === "string" && /^-?\d+$/.test(val)) {
    const out = BigInt(val);
    return out >= min ? out : fallback;
  }
  return fallback;
}

export function parseOptionalBigIntSetting(raw: unknown, min = 0n): bigint | null {
  if (raw === null || raw === undefined) return null;
  const val = typeof raw === "string" ? raw.trim() : raw;
  if (typeof val === "bigint") return val >= min ? val : null;
  if (typeof val === "number" && Number.isSafeInteger(val)) {
    const out = BigInt(val);
    return out >= min ? out : null;
  }
  if (typeof val === "string" && /^-?\d+$/.test(val)) {
    const out = BigInt(val);
    return out >= min ? out : null;
  }
  return null;
}

export function parseOptionalBoundedIntSetting(
  raw: unknown,
  min: number,
  max: number,
): number | null {
  if (raw === null || raw === undefined) return null;
  let parsed: number | null = null;
  if (typeof raw === "number" && Number.isSafeInteger(raw)) {
    parsed = raw;
  } else if (typeof raw === "bigint") {
    const num = Number(raw);
    if (Number.isSafeInteger(num) && BigInt(num) === raw) parsed = num;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isSafeInteger(num)) parsed = num;
    }
  }
  if (parsed === null || parsed < min || parsed > max) return null;
  return parsed;
}

export function parseOperations(raw: string[] | null | undefined): Operation[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: Operation[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && VALID_OPERATIONS.has(entry)) {
      out.push(entry as Operation);
    }
  }
  return out;
}

function parseNonNegativeAtomsValue(raw: unknown): bigint | null {
  if (typeof raw === "bigint") return raw >= 0n ? raw : null;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return BigInt(raw);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return null;
}

export function parseFallbackSubsidyPolicy(
  raw: FallbackSubsidyPolicy | Record<string, unknown> | string | null | undefined,
): ParsedFallbackSubsidyPolicy | null {
  const parsed = parseJsonField<Record<string, unknown>>(
    raw as Record<string, unknown> | string | null | undefined,
    {},
  );
  if (!parsed || typeof parsed !== "object" || parsed.enabled !== true) return null;
  const maxPerReq = parseNonNegativeAtomsValue(parsed.max_subsidy_per_request_atoms);
  const maxPerHour = parseNonNegativeAtomsValue(parsed.max_subsidy_per_hour_atoms);
  if (maxPerReq === null || maxPerHour === null || maxPerReq <= 0n || maxPerHour <= 0n) {
    return null;
  }
  return {
    enabled: true,
    maxSubsidyPerRequestAtoms: maxPerReq,
    maxSubsidyPerHourAtoms: maxPerHour,
  };
}

function parseOverdraftSettings(settings: ReadonlyMap<string, unknown>): OverdraftSettings {
  const integer = (
    key: "overdraft_topup_ratio_bps" | "overdraft_topup_hold_days",
    strictest: number,
  ): number => {
    const { min, max, fallback } = BILLING_POLICY_RANGES[key];
    if (!settings.has(key)) return fallback;
    return parseOptionalBoundedIntSetting(settings.get(key), min, max) ?? strictest;
  };
  const debtKey = "overdraft_daily_new_debt_limit_usd_atoms";
  const debtLimit = settings.has(debtKey)
    ? (parseNonNegativeAtomsValue(settings.get(debtKey)) ?? 0n)
    : NEW_DEBT_LIMIT_USD_ATOMS.fallback;
  const limits = settings.get("overdraft_limit_by_currency");
  return {
    limitAtomsByCurrency: new Map(
      Object.entries(limits && typeof limits === "object" ? limits : {}).map(
        ([currency, value]) => [currency, parseNonNegativeAtomsValue(value) ?? 0n],
      ),
    ),
    topupRatioBps: integer("overdraft_topup_ratio_bps", 0),
    topupHoldDays: integer(
      "overdraft_topup_hold_days",
      BILLING_POLICY_RANGES.overdraft_topup_hold_days.max,
    ),
    dailyNewDebtLimitUsdAtoms: debtLimit > NEW_DEBT_LIMIT_USD_ATOMS.max ? 0n : debtLimit,
  };
}

export function parsePlatformSettings(
  settingRows: readonly { key: string; value: unknown }[],
): PlatformSettings {
  const settingsMap = new Map<string, unknown>(
    settingRows.map((row) => [row.key, parseJsonField(row.value, row.value)]),
  );
  const rawCurrency = settingsMap.get("default_settlement_currency");
  const billingPolicy = (key: BillingPolicyIntegerKey): number => {
    const range: IntegerSettingRange = BILLING_POLICY_RANGES[key];
    const value = parseOptionalBoundedIntSetting(settingsMap.get(key), 0, range.max);
    return value !== null && isWithinSettingRange(value, range) ? value : range.fallback;
  };
  const reservationMode = (key: string): ReservationMode =>
    RESERVATION_MODES.find((mode) => mode === settingsMap.get(key)) ?? "shadow";
  return {
    defaultSettlementCurrency:
      typeof rawCurrency === "string" && rawCurrency.length > 0 ? rawCurrency : "USD",
    globalMinBalanceUsdAtoms: parseBigIntSetting(
      settingsMap.get("global_min_balance_usd_atoms"),
      0n,
      0n,
    ),
    globalMinBalanceCnyAtoms: parseOptionalBigIntSetting(
      settingsMap.get("global_min_balance_cny_atoms"),
      0n,
    ),
    globalMinBalancePointsAtoms: parseBigIntSetting(
      settingsMap.get("global_min_balance_points_atoms"),
      0n,
      0n,
    ),
    reservationOutputCapTokens: parseOptionalBoundedIntSetting(
      settingsMap.get("reservation_output_cap_tokens"),
      64,
      1_000_000,
    ),
    reservationInputSafetyBps: billingPolicy("reservation_input_safety_bps"),
    reservationOutputSegmentTokens: billingPolicy("reservation_output_segment_tokens"),
    reservationSessionEvidenceMode: reservationMode("reservation_session_evidence_mode"),
    reservationCacheMode: reservationMode("reservation_cache_mode"),
    reservationCacheRecoverHits: billingPolicy("reservation_cache_recover_hits"),
    overdraft: parseOverdraftSettings(settingsMap),
    reservationMinOutputTokens: billingPolicy("reservation_min_output_tokens"),
    unpaidOrgMaxConcurrency: billingPolicy("unpaid_org_max_concurrency"),
    unpaidOrgStrictInput: settingsMap.get("unpaid_org_strict_input") !== false,
    sessionKeyAffinityEnabled: settingsMap.get("session_key_affinity_enabled") !== false,
    defaultOrgRpm: parseOptionalBoundedIntSetting(
      settingsMap.get("default_org_rpm"),
      1,
      10_000_000,
    ),
    defaultOrgTpm: parseOptionalBigIntSetting(settingsMap.get("default_org_tpm"), 1n),
    gatewayIpAuthFailLimit:
      parseOptionalBoundedIntSetting(settingsMap.get("gateway_ip_auth_fail_limit"), 0, 100_000) ??
      30,
    gatewayIpAuthBlockSec:
      parseOptionalBoundedIntSetting(settingsMap.get("gateway_ip_auth_block_sec"), 10, 86_400) ??
      300,
    gatewayIpRpmLimit:
      parseOptionalBoundedIntSetting(settingsMap.get("gateway_ip_rpm_limit"), 0, 1_000_000) ?? 0,
  };
}

export function filterNonEmptyStrings(raw: string[] | null | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

export function parseOptionalObject<T extends Record<string, unknown>>(
  raw: T | string | null | undefined,
): T | undefined {
  const parsed = parseJsonField<T | Record<string, unknown>>(raw, {});
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  return Object.keys(parsed).length > 0 ? (parsed as T) : undefined;
}

const MAX_BOUNDARY_TIMER_MS = 2_000_000_000;
const BOUNDARY_TIMER_BUFFER_MS = 30;

export type BoundaryTimer = {
  schedule(delayMs: number | null | undefined, onFire: () => void): void;
  clear(): void;
};

export function createBoundaryTimer(): BoundaryTimer {
  let handle: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (handle) {
      clearTimeout(handle);
      handle = null;
    }
  };
  return {
    schedule(delayMs, onFire) {
      clear();
      if (delayMs === null || delayMs === undefined || !Number.isFinite(delayMs) || delayMs <= 0) {
        return;
      }
      const waitMs = Math.min(
        MAX_BOUNDARY_TIMER_MS,
        Math.max(BOUNDARY_TIMER_BUFFER_MS, Math.ceil(delayMs) + BOUNDARY_TIMER_BUFFER_MS),
      );
      handle = setTimeout(() => {
        handle = null;
        onFire();
      }, waitMs);
      handle.unref();
    },
    clear,
  };
}
