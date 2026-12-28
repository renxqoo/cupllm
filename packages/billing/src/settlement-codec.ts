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

function atomText(value: bigint | undefined): string | null {
  return value === undefined ? null : value.toString();
}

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
    atomText(item.inputTokens),
    atomText(item.outputTokens),
    atomText(item.cacheReadTokens),
    atomText(item.cacheWrite5mTokens),
    atomText(item.cacheWrite1hTokens),
    atomText(item.reasoningTokens),
    atomText(item.mediaUnits),
    item.customerCostAtoms.toString(),
    atomText(item.supplierCostAtoms),
    atomText(item.supplierCostUsdAtoms),
    atomText(item.subsidyAtoms),
    item.latencyMs ?? null,
    item.errorCode ?? null,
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
    atomText(item.inputTokens),
    atomText(item.outputTokens),
    atomText(item.cacheReadTokens),
    atomText(item.cacheWrite5mTokens),
    atomText(item.cacheWrite1hTokens),
    atomText(item.reasoningTokens),
    atomText(item.mediaUnits),
    item.customerCostAtoms.toString(),
    atomText(item.supplierCostAtoms),
    atomText(item.supplierCostUsdAtoms),
    atomText(item.subsidyAtoms),
    item.latencyMs ?? null,
    item.errorCode ?? null,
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
  for (let i = 0; i < fields.length; i++)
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
  const item = Array.isArray(entry?.item) ? unpack(entry.item) : entry?.item;
  if (item) {
    for (let i = 0; i < INTEGER_FIELD_KEYS.length; i++) {
      const field = INTEGER_FIELD_KEYS[i]!;
      const value: unknown = item[field];
      if (value === undefined) continue;
      if (typeof value !== "string" || !isDigits(value))
        throw new Error("Invalid settlement quantity");
      item[field] = BigInt(value);
    }
  }
  if (
    item?.requestId !== requestId ||
    !UUID_RE.test(requestId) ||
    typeof item.organizationId !== "string" ||
    !UUID_RE.test(item.organizationId) ||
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
