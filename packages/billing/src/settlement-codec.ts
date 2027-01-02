import { readJsonObject } from "@gateway/db";
import { isSettlementCurrency } from "@gateway/kernel";
import { UUID_RE, type PendingSettlement, type SettlementItem } from "./types.ts";

type AtomField = {
  [K in keyof SettlementItem]-?: bigint extends SettlementItem[K] ? K : never;
}[keyof SettlementItem];

const INTEGER_FIELDS: Record<AtomField, true> = {
  inputTokens: true,
  outputTokens: true,
  cacheReadTokens: true,
  cacheWrite5mTokens: true,
  cacheWrite1hTokens: true,
  cacheWrite12hTokens: true,
  reasoningTokens: true,
  mediaUnits: true,
  customerCostAtoms: true,
  supplierCostAtoms: true,
  supplierCostUsdAtoms: true,
  subsidyAtoms: true,
};

const INTEGER_FIELD_KEYS = Object.keys(INTEGER_FIELDS) as AtomField[];

type StoredField = Exclude<keyof SettlementItem, "id" | "requestId" | "organizationId">;
const positions = {
  createdAt: 0,
  apiKeyId: 1,
  modelId: 2,
  channelId: 3,
  channelKeyId: 4,
  operation: 5,
  status: 6,
  customerCurrency: 7,
  supplierCurrency: 8,
  fxRateSnapshot: 9,
  memberUserId: 10,
  spendWindowKey: 11,
  responseId: 12,
  ttftMs: 13,
  pricingSnapshot: 14,
  inputTokens: 15,
  outputTokens: 16,
  cacheReadTokens: 17,
  cacheWrite5mTokens: 18,
  cacheWrite1hTokens: 19,
  reasoningTokens: 20,
  mediaUnits: 21,
  customerCostAtoms: 22,
  supplierCostAtoms: 23,
  supplierCostUsdAtoms: 24,
  subsidyAtoms: 25,
  latencyMs: 26,
  errorCode: 27,
  cacheWrite12hTokens: 28,
} satisfies Record<StoredField, number>;
const fields = (Object.keys(positions) as StoredField[]).sort(
  (a, b) => positions[a] - positions[b],
);

export type StoredRow = {
  request_id: string;
  organization_id: string;
  charge_id: string | null;
  payload: string;
  recover_after_ms: string;
};

const optBig = (value: bigint | undefined) => (value !== undefined ? value.toString() : null);

function packStoredFields(item: SettlementItem): unknown[] {
  return [
    item.createdAt ?? null,
    item.apiKeyId ?? null,
    item.modelId,
    item.channelId ?? null,
    item.channelKeyId ?? null,
    item.operation,
    item.status,
    item.customerCurrency,
    item.supplierCurrency ?? null,
    item.fxRateSnapshot ?? null,
    item.memberUserId ?? null,
    item.spendWindowKey ?? null,
    item.responseId ?? null,
    item.ttftMs ?? null,
    item.pricingSnapshot ?? null,
    optBig(item.inputTokens),
    optBig(item.outputTokens),
    optBig(item.cacheReadTokens),
    optBig(item.cacheWrite5mTokens),
    optBig(item.cacheWrite1hTokens),
    optBig(item.reasoningTokens),
    optBig(item.mediaUnits),
    item.customerCostAtoms.toString(),
    optBig(item.supplierCostAtoms),
    optBig(item.supplierCostUsdAtoms),
    optBig(item.subsidyAtoms),
    item.latencyMs ?? null,
    item.errorCode ?? null,
    optBig(item.cacheWrite12hTokens),
  ];
}

function packFullItem(item: SettlementItem): unknown[] {
  return [
    item.requestId,
    item.organizationId,
    item.id ?? null,
    item.createdAt ?? null,
    item.apiKeyId ?? null,
    item.modelId,
    item.channelId ?? null,
    item.channelKeyId ?? null,
    item.operation,
    item.status,
    item.customerCurrency,
    item.supplierCurrency ?? null,
    item.fxRateSnapshot ?? null,
    item.memberUserId ?? null,
    item.spendWindowKey ?? null,
    item.responseId ?? null,
    item.ttftMs ?? null,
    item.pricingSnapshot ?? null,
    optBig(item.inputTokens),
    optBig(item.outputTokens),
    optBig(item.cacheReadTokens),
    optBig(item.cacheWrite5mTokens),
    optBig(item.cacheWrite1hTokens),
    optBig(item.reasoningTokens),
    optBig(item.mediaUnits),
    item.customerCostAtoms.toString(),
    optBig(item.supplierCostAtoms),
    optBig(item.supplierCostUsdAtoms),
    optBig(item.subsidyAtoms),
    item.latencyMs ?? null,
    item.errorCode ?? null,
    optBig(item.cacheWrite12hTokens),
  ];
}

function encodeDirect(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(value, (_key, field) =>
      typeof field === "bigint" ? field.toString() : field,
    );
  }
}

export function encodePayload(item: SettlementItem): string {
  return encodeDirect(packStoredFields(item));
}

export function encodeSettlement(entry: PendingSettlement & { readonly stream?: string }): string {
  const { item, stream, recoverAfterMs, interrupted } = entry;
  const packed = packFullItem(item);
  if (stream !== undefined) {
    return encodeDirect(
      interrupted !== undefined
        ? { stream, recoverAfterMs, interrupted, item: packed }
        : { stream, recoverAfterMs, item: packed },
    );
  }
  return encodeDirect(
    interrupted !== undefined
      ? { recoverAfterMs, interrupted, item: packed }
      : { recoverAfterMs, item: packed },
  );
}

function isDigits(raw: string): boolean {
  const len = raw.length;
  if (len === 0) return false;
  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function unpack(values: unknown): SettlementItem {
  if (!Array.isArray(values) || values.length !== fields.length + 3)
    throw new Error("Invalid settlement field count");
  const [requestId, organizationId, id] = values;
  if (id !== null && typeof id !== "string") throw new Error("Invalid settlement owner");
  const item: Record<string, unknown> = { requestId, organizationId };
  if (id !== null) item.id = id;
  for (let i = 0; i < values.length - 3; i++)
    if (values[i + 3] !== null) item[fields[i]!] = values[i + 3];
  return item as SettlementItem;
}

function readRow(row: StoredRow) {
  const payload: unknown = JSON.parse(row.payload);
  if (!Array.isArray(payload)) throw new Error("Invalid settlement payload");
  return {
    item: unpack([row.request_id, row.organization_id, row.charge_id, ...payload]),
    recoverAfterMs: Number(row.recover_after_ms),
  };
}

export function decodeSettlement(requestId: string, raw: string | StoredRow): PendingSettlement {
  const entry = (typeof raw === "string" ? JSON.parse(raw) : readRow(raw)) as
    (Partial<PendingSettlement> & { stream?: string }) | null;
  const stored = entry?.item;
  const prior = typeof raw === "string" && (!Array.isArray(stored) || stored.length === 31);
  const item = Array.isArray(stored) ? unpack(prior ? [...stored, null] : stored) : stored;
  if (item) {
    for (let i = 0; i < INTEGER_FIELD_KEYS.length; i++) {
      const field = INTEGER_FIELD_KEYS[i]!;
      const value: unknown = item[field];
      if (value === undefined) continue;
      if (typeof value !== "string" || !isDigits(value))
        throw new Error("Invalid settlement quantity");
      item[field] = BigInt(value);
    }
    if (prior && item.cacheWrite12hTokens === undefined && !item.cacheWrite1hTokens) {
      const usage = readJsonObject(item.pricingSnapshot?.usage);
      const long = usage?.cache_write_12h_tokens;
      if (
        item.cacheWrite5mTokens !== undefined &&
        usage?.cache_write_tokens === String(item.cacheWrite5mTokens) &&
        typeof long === "string" &&
        isDigits(long) &&
        BigInt(long) <= item.cacheWrite5mTokens &&
        usage.cache_write_5m_tokens === undefined &&
        usage.cache_write_1h_tokens === undefined
      ) {
        item.cacheWrite12hTokens = BigInt(long);
        item.cacheWrite5mTokens -= item.cacheWrite12hTokens;
      }
    }
  }
  if (
    item?.requestId !== requestId ||
    !UUID_RE.test(requestId) ||
    typeof item.organizationId !== "string" ||
    !UUID_RE.test(item.organizationId) ||
    typeof item.modelId !== "string" ||
    !UUID_RE.test(item.modelId) ||
    typeof item.operation !== "string" ||
    !item.operation.trim() ||
    (item.status !== "SETTLED" && item.status !== "ERROR") ||
    !isSettlementCurrency(item.customerCurrency) ||
    typeof item.customerCostAtoms !== "bigint" ||
    typeof entry?.recoverAfterMs !== "number" ||
    !Number.isSafeInteger(entry.recoverAfterMs)
  )
    throw new Error("Pending settlement is incomplete");
  return {
    item,
    recoverAfterMs: entry.recoverAfterMs,
    ...(entry.stream || entry.interrupted ? { interrupted: true } : {}),
  };
}
