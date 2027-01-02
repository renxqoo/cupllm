import type {
  ApiKeySpendWindow,
  PricingSnapshotSummary,
  UsageChargeStatus,
  UsageRollupWatermark,
  WalletGrantSource,
} from "@gateway/db";
import {
  type CurrencyCode,
  DomainError,
  MAX_LUA_SAFE_ATOMS,
  MAX_SAFE_TPM_LIMIT,
  type SettlementCurrency,
  isLuaSafeAtoms,
} from "@gateway/kernel";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAILY_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTHLY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const GRACE_48H_SEC = 48 * 3600;
export const DEFAULT_HOLD_TTL_MS = 30_000;
export const DEFAULT_GATEWAY_HEARTBEAT_TTL_SEC = 15;
export const DEFAULT_KEY_PREFIX = "stg";
export type SpendWindowKey = string;
export type StrRow<K extends string> = Record<K, string>;
type U<T> = T | undefined;
type NU<T> = T | null | undefined;
type R<K extends string, V> = Record<K, V>;
type PR<K extends string, V> = Partial<Record<K, V>>;

export class BillingError extends DomainError {
  constructor(
    code: string,
    message: string,
    public readonly httpStatus = 400,
    opts?: ErrorOptions,
  ) {
    super(code, message);
    this.name = "BillingError";
    if (opts?.cause !== undefined) this.cause = opts.cause;
  }
}
export class QuotaUnavailableError extends BillingError {
  constructor(message: string, opts?: ErrorOptions) {
    super("QUOTA_UNAVAILABLE", message, 503, opts);
    this.name = "QuotaUnavailableError";
  }
}

const MAX_INT64_ATOMS = 9_223_372_036_854_775_807n;

export const cmpAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const minBig = (a: bigint, b: bigint) => (a < b ? a : b);
export const sha256Hex = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
export const assertNoPipe = (v: string, f: string) => {
  if (v.includes("|")) throw new BillingError("INVALID_ARGUMENT", `${f} cannot contain '|'`);
};
export const assertLuaSafeAtoms = (a: bigint, f: string) => {
  if (!isLuaSafeAtoms(a))
    throw new BillingError("ATOMS_OVERFLOW", `${f} exceeds ${MAX_LUA_SAFE_ATOMS}`, 422);
};
export const assertNonNegAtoms = (a: bigint, f: string) => {
  if (a < 0n) throw new BillingError("INVALID_ARGUMENT", `${f} must be nonnegative`);
  assertLuaSafeAtoms(a, f);
};
export const assertNonNegInt64Atoms = (a: bigint, f: string) => {
  if (a < 0n) throw new BillingError("INVALID_ARGUMENT", `${f} must be nonnegative`);
  if (a > MAX_INT64_ATOMS)
    throw new BillingError("ATOMS_OVERFLOW", `${f} exceeds ${MAX_INT64_ATOMS}`, 422);
};
export const assertNonNegFiniteMs = (v: number, f: string): number => {
  if (!Number.isFinite(v) || v < 0)
    throw new BillingError("INVALID_ARGUMENT", `${f} must be finite and nonnegative`);
  return Math.trunc(v);
};
export const assertPositiveTtlMs = (v: number, f: string): number => {
  if (!Number.isFinite(v) || v < 1)
    throw new BillingError("INVALID_ARGUMENT", `${f} must be a positive finite number`);
  return Math.trunc(v);
};
export const assertNonNegLimit = (v: number | null | undefined, f: string): number => {
  if (v === undefined || v === null) return 0;
  if (!Number.isSafeInteger(v) || v < 0)
    throw new BillingError("INVALID_ARGUMENT", `${f} must be a nonnegative safe integer`);
  return v;
};
export const assertNonNegTpmLimit = (v: bigint | null | undefined, f: string): bigint => {
  if (v === undefined || v === null) return 0n;
  if (v < 0n) throw new BillingError("INVALID_ARGUMENT", `${f} must be nonnegative`);
  if (v > MAX_SAFE_TPM_LIMIT)
    throw new BillingError("ATOMS_OVERFLOW", `${f} exceeds ${MAX_SAFE_TPM_LIMIT}`, 422);
  return v;
};
export const assertOrgBalance = (b: HydratedOrgBalance) => {
  assertNoPipe(b.organizationId, "organizationId");
  assertLuaSafeAtoms(b.exactAvailAtoms, "exactAvailAtoms");
  assertNonNegFiniteMs(b.hydratedAsOfMs, "hydratedAsOfMs");
  assertNonNegFiniteMs(b.nextExpiryMs, "nextExpiryMs");
};
export const assertKeySpend = (s: HydratedKeySpend) => {
  assertNoPipe(s.apiKeyId, "apiKeyId");
  assertNoPipe(s.windowKey, "windowKey");
  assertNonNegAtoms(s.spentAtoms, "spentAtoms");
};
export const assertMemberAllocation = (m: HydratedMemberAllocation) => {
  assertNoPipe(m.organizationId, "organizationId");
  assertNoPipe(m.userId, "userId");
  assertNonNegAtoms(m.allocatedAtoms, "allocatedAtoms");
  assertNonNegAtoms(m.spentAtoms, "spentAtoms");
  assertNonNegFiniteMs(m.expiresAtMs, "expiresAtMs");
};
export const assertKeepHoldRequest = (req: KeepHoldRequest) => {
  assertNoPipe(req.organizationId, "organizationId");
  assertNoPipe(req.requestId, "requestId");
  assertNoPipe(req.apiKeyId ?? "", "apiKeyId");
  assertNoPipe(req.spendWindowKey ?? "", "spendWindowKey");
  assertNoPipe(req.memberUserId ?? "", "memberUserId");
  assertNonNegAtoms(req.holdAtoms, "holdAtoms");
  assertNonNegAtoms(req.actualTokens, "actualTokens");
  assertNonNegFiniteMs(req.ttlMs, "ttlMs");
};
export const assertSubsidyRequest = (req: SubsidyBudgetRequest): number => {
  assertNoPipe(req.budgetKey, "budgetKey");
  assertNoPipe(req.id, "id");
  assertNonNegAtoms(req.amountAtoms, "amountAtoms");
  assertNonNegAtoms(req.maxPerRequestAtoms, "maxPerRequestAtoms");
  assertNonNegInt64Atoms(req.maxPerHourAtoms, "maxPerHourAtoms");
  return assertNonNegFiniteMs(req.nowMs, "nowMs");
};
export const assertSyncSettleRequest = (req: SyncSettleRequest) => {
  assertNoPipe(req.organizationId, "organizationId");
  assertNoPipe(req.requestId, "requestId");
  assertOrgBalance(req.orgBalance);
  if (req.actualTokens !== undefined) assertNonNegAtoms(req.actualTokens, "actualTokens");
  if (req.keySpend) {
    assertKeySpend(req.keySpend);
    resolveWindowExpireSec(req.keySpend.windowKey, req.keySpendWindow);
  }
  if (req.memberAllocation) assertMemberAllocation(req.memberAllocation);
};
export const toBigInt = (raw: unknown, f: string): bigint => {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isInteger(raw)) return BigInt(raw);
  if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) return BigInt(raw.trim());
  throw new BillingError("INVALID_STATE", `Invalid int for ${f}`, 500);
};
export const toNum = (raw: unknown, f: string): number => {
  const n = Number(typeof raw === "string" ? raw.trim() : raw);
  if (Number.isFinite(n)) return n;
  throw new BillingError("INVALID_STATE", `Invalid num for ${f}`, 500);
};

export function computeSpendWindowKey(window: ApiKeySpendWindow, nowMs: number): SpendWindowKey {
  if (!Number.isFinite(nowMs)) throw new RangeError("nowMs must be finite");
  if (window === "LIFETIME") return "LIFETIME";
  const iso = new Date(nowMs).toISOString();
  if (window === "DAILY") return iso.slice(0, 10);
  if (window === "MONTHLY") return iso.slice(0, 7);
  throw new TypeError(`Unsupported spend window: ${String(window)}`);
}

const windowExpireCache = new Map<string, number>();

export function windowExpireAtEpochSec(window: ApiKeySpendWindow, windowKey: string): number {
  if (window === "LIFETIME") {
    if (windowKey !== "LIFETIME") throw new RangeError(`Expected LIFETIME, got ${windowKey}`);
    return 0;
  }
  const cacheKey = `${window}:${windowKey}`;
  const cached = windowExpireCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const re = window === "DAILY" ? DAILY_RE : window === "MONTHLY" ? MONTHLY_RE : null;
  const m = re?.exec(windowKey);
  if (!m) throw new RangeError(`Invalid ${String(window)} windowKey: ${windowKey}`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 1)];
  let sec: number;
  if (window === "MONTHLY") {
    sec = Math.floor(Date.UTC(y, mo, 1) / 1000) + GRACE_48H_SEC;
  } else {
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d)
      throw new RangeError(`Invalid date: ${windowKey}`);
    sec = Math.floor(Date.UTC(y, mo - 1, d + 1) / 1000) + GRACE_48H_SEC;
  }
  if (windowExpireCache.size >= 32) windowExpireCache.clear();
  windowExpireCache.set(cacheKey, sec);
  return sec;
}

export const inferWindowFromKey = (k: string): ApiKeySpendWindow | undefined =>
  k === "LIFETIME"
    ? "LIFETIME"
    : DAILY_RE.test(k)
      ? "DAILY"
      : MONTHLY_RE.test(k)
        ? "MONTHLY"
        : undefined;
export const resolveWindowExpireSec = (k: string, w?: ApiKeySpendWindow | null) => {
  const win = w ?? inferWindowFromKey(k);
  return win ? windowExpireAtEpochSec(win, k) : 0;
};

const NO_OVERDRAFT = { gapAtoms: 0n, limitAtoms: 0n };

export function normalizeReserveRequest(
  req: ReserveRequest,
  defTtl: number,
  defGw: string,
  nowMs: number,
) {
  assertNonNegFiniteMs(nowMs, "nowMs");
  const [apiKeyId, gwId, minBal, memberUserId, modelId] = [
    req.apiKeyId ?? "",
    req.gwId ?? defGw,
    req.minBalanceAtoms ?? 0n,
    req.memberUserId ?? "",
    req.modelId ?? "",
  ];
  for (const s of [req.organizationId, req.requestId, apiKeyId, gwId, memberUserId, modelId])
    assertNoPipe(s, "reserve arg");
  assertNonNegAtoms(req.maxEstAtoms, "maxEstAtoms");
  assertNonNegAtoms(minBal, "minBalanceAtoms");
  const { gapAtoms: overdraft, limitAtoms: overdraftLimit } = req.overdraft ?? NO_OVERDRAFT;
  assertNonNegAtoms(overdraft, "overdraft.gapAtoms");
  assertNonNegAtoms(overdraftLimit, "overdraft.limitAtoms");
  if (overdraft > req.maxEstAtoms) throw new RangeError("overdraft exceeds the reservation");
  let [spendLimit, windowKey, winExpSec]: [bigint | null, string, number] = [null, "", 0];
  let spendWindow: ApiKeySpendWindow | null = null;
  const explicitWindowKey = req.windowKey !== undefined;
  if (apiKeyId && req.spendLimitAtoms !== null && req.spendLimitAtoms !== undefined) {
    assertNonNegAtoms(req.spendLimitAtoms, "spendLimitAtoms");
    const win = req.spendLimitWindow ?? "LIFETIME";
    spendWindow = win;
    windowKey = req.windowKey ?? computeSpendWindowKey(win, nowMs);
    assertNoPipe(windowKey, "windowKey");
    [spendLimit, winExpSec] = [req.spendLimitAtoms, windowExpireAtEpochSec(win, windowKey)];
  }
  const ttlMs = assertPositiveTtlMs(req.ttlMs ?? defTtl, "ttlMs");
  const estTokens = req.estTokens ?? 0n;
  assertNonNegAtoms(estTokens, "estTokens");
  return {
    orgId: req.organizationId,
    requestId: req.requestId,
    apiKeyId,
    memberUserId,
    modelId,
    gwId,
    maxEst: req.maxEstAtoms,
    overdraft,
    overdraftLimit,
    minBal,
    ttlMs,
    orgMaxConc: assertNonNegLimit(req.orgMaxConcurrency, "orgMaxConcurrency"),
    keyMaxConc: assertNonNegLimit(req.keyMaxConcurrency, "keyMaxConcurrency"),
    orgRpmLimit: assertNonNegLimit(req.orgRpmLimit, "orgRpmLimit"),
    orgTpmLimit: assertNonNegTpmLimit(req.orgTpmLimit, "orgTpmLimit"),
    rpmLimit: assertNonNegLimit(req.rpmLimit, "rpmLimit"),
    tpmLimit: assertNonNegTpmLimit(req.tpmLimit, "tpmLimit"),
    orgModelMaxConc: assertNonNegLimit(req.orgModelMaxConcurrency, "orgModelMaxConcurrency"),
    orgModelRpmLimit: assertNonNegLimit(req.orgModelRpmLimit, "orgModelRpmLimit"),
    orgModelTpmLimit: assertNonNegTpmLimit(req.orgModelTpmLimit, "orgModelTpmLimit"),
    keyModelMaxConc: assertNonNegLimit(req.keyModelMaxConcurrency, "keyModelMaxConcurrency"),
    keyModelRpmLimit: assertNonNegLimit(req.keyModelRpmLimit, "keyModelRpmLimit"),
    keyModelTpmLimit: assertNonNegTpmLimit(req.keyModelTpmLimit, "keyModelTpmLimit"),
    estTokens,
    spendLimit,
    spendWindow,
    explicitWindowKey,
    windowKey,
    winExpSec,
    toLease: (
      spendWindowKey: string | null,
      reservedAtMs: number,
      configEpoch: number,
      balanceVersion: bigint,
      overdraftAtoms: bigint,
    ): HoldLease => ({
      organizationId: req.organizationId,
      requestId: req.requestId,
      apiKeyId: apiKeyId || null,
      memberUserId: memberUserId || null,
      holdAtoms: req.maxEstAtoms - overdraftAtoms,
      overdraftAtoms,
      spendWindowKey,
      gwId,
      reservedAtMs,
      expiresAtMs: reservedAtMs + ttlMs,
      balanceVersion,
      configEpoch,
    }),
  };
}

export type OrgSyncState = {
  ver: bigint;
  asOf: number;
  avail: bigint | null;
  frozen: boolean;
  nextExp: number;
};

export function groupValidSyncSettles(reqs: readonly SyncSettleRequest[]): {
  byOrg: Map<string, { idx: number; req: SyncSettleRequest }[]>;
  hasError: boolean;
  firstError: unknown;
} {
  const byOrg = new Map<string, { idx: number; req: SyncSettleRequest }[]>();
  let hasError = false;
  let firstError: unknown;
  for (let i = 0; i < reqs.length; i++) {
    const req = reqs[i]!;
    try {
      assertSyncSettleRequest(req);
    } catch (err) {
      if (!hasError) {
        hasError = true;
        firstError = err;
      }
      continue;
    }
    const list = byOrg.get(req.organizationId) ?? [];
    list.push({ idx: i, req });
    byOrg.set(req.organizationId, list);
  }
  return { byOrg, hasError, firstError };
}

export function selectBestOrgBalance(balances: readonly HydratedOrgBalance[]): HydratedOrgBalance {
  let best = balances[0]!;
  for (let i = 1; i < balances.length; i++) {
    const ob = balances[i]!;
    if (
      ob.balanceVersion > best.balanceVersion ||
      (ob.balanceVersion === best.balanceVersion &&
        Math.trunc(ob.hydratedAsOfMs) > Math.trunc(best.hydratedAsOfMs))
    ) {
      best = ob;
    }
  }
  return best;
}

export function stepOrgSyncUpdated(
  state: OrgSyncState,
  ob: HydratedOrgBalance,
  orgApplied: boolean,
): boolean {
  const asOf = Math.trunc(ob.hydratedAsOfMs);
  const nextExp = Math.trunc(ob.nextExpiryMs);
  const changedSameVer =
    state.avail === null ||
    ob.exactAvailAtoms !== state.avail ||
    ob.frozenDebt !== state.frozen ||
    nextExp !== state.nextExp;
  const updated =
    orgApplied &&
    (state.ver < 0n ||
      ob.balanceVersion > state.ver ||
      (ob.balanceVersion === state.ver && asOf > state.asOf && changedSameVer));
  if (updated) {
    state.ver = ob.balanceVersion;
    state.asOf = asOf;
    state.avail = ob.exactAvailAtoms;
    state.frozen = ob.frozenDebt;
    state.nextExp = nextExp;
  }
  return updated;
}

export type HydratedOrgBalance = R<"cashAtoms" | "grantAtoms" | "subscriptionAtoms", bigint> &
  R<"exactAvailAtoms" | "balanceVersion", bigint> &
  R<"hydratedAsOfMs" | "nextExpiryMs", number> & {
    organizationId: string;
    currency: SettlementCurrency;
    frozenDebt: boolean;
    hasPendingCharges?: boolean;
  };
export type HydratedKeySpend = R<"spentAtoms" | "spendVersion", bigint> &
  R<"apiKeyId" | "windowKey", string> & { currency: SettlementCurrency; organizationId?: string };
export type HydratedMemberAllocation = R<
  "allocatedAtoms" | "spentAtoms" | "allocationVersion",
  bigint
> &
  R<"organizationId" | "userId", string> & {
    currency: SettlementCurrency;
    expiresAtMs: number;
    revoked: boolean;
  };
export type RateLimitScope = "org" | "api_key" | "org_model" | "key_model";
export type RateLimitKind = "rpm" | "tpm" | "concurrency";
export type RateLimitHeaderState = {
  readonly limit: number;
  readonly remaining: number;
  readonly resetMs: number;
};
export type RateLimitInfo = {
  readonly requests?: U<RateLimitHeaderState>;
  readonly tokens?: U<RateLimitHeaderState>;
  readonly retryAfterMs?: U<number>;
  readonly scope?: U<RateLimitScope>;
  readonly limitKind?: U<RateLimitKind>;
  readonly limitValue?: U<number>;
  readonly singleRequestExceedsLimit?: U<boolean>;
};
export function requestRateLimit(
  scope: RateLimitScope,
  limit: number,
  retryAfterMs: number,
): RateLimitInfo {
  return {
    scope,
    limitKind: "rpm",
    limitValue: limit,
    retryAfterMs,
    requests: { limit, remaining: 0, resetMs: retryAfterMs },
  };
}
export type CountRequestInput = R<"organizationId" | "apiKeyId", string> &
  R<"orgRpmLimit" | "rpmLimit", NU<number>> & { nowMs?: U<number> };
export type CountRequestResult =
  { readonly allowed: true } | { readonly allowed: false; readonly rateLimit: RateLimitInfo };
export type ReserveRejectReason =
  | "KEY_REVOKED"
  | "FROZEN_DEBT"
  | "DUPLICATE_REQUEST"
  | "ORG_CONCURRENCY_LIMIT"
  | "KEY_CONCURRENCY_LIMIT"
  | "ORG_MODEL_CONCURRENCY_LIMIT"
  | "KEY_MODEL_CONCURRENCY_LIMIT"
  | "RATE_LIMIT_RPM"
  | "RATE_LIMIT_TPM"
  | "INSUFFICIENT_BALANCE"
  | "KEY_SPEND_LIMIT_EXCEEDED"
  | "MEMBER_ALLOCATION_EXCEEDED";
export type ReserveRequest = R<"organizationId" | "requestId", string> &
  PR<"apiKeyId" | "keyHash" | "memberUserId" | "modelId", NU<string>> &
  PR<"gwId" | "windowKey", U<string>> &
  PR<"ttlMs" | "nowMs", U<number>> &
  PR<
    | "orgMaxConcurrency"
    | "keyMaxConcurrency"
    | "orgRpmLimit"
    | "rpmLimit"
    | "orgModelMaxConcurrency"
    | "orgModelRpmLimit"
    | "keyModelMaxConcurrency"
    | "keyModelRpmLimit",
    NU<number>
  > &
  PR<"minBalanceAtoms" | "estTokens", U<bigint>> &
  PR<
    "orgTpmLimit" | "tpmLimit" | "orgModelTpmLimit" | "keyModelTpmLimit" | "spendLimitAtoms",
    NU<bigint>
  > & {
    maxEstAtoms: bigint;
    overdraft?: U<{ readonly gapAtoms: bigint; readonly limitAtoms: bigint }>;
    spendLimitWindow?: NU<ApiKeySpendWindow>;
  };
export type HeldFunds = R<"holdAtoms" | "overdraftAtoms", bigint>;
export type HoldLease = R<"holdAtoms" | "overdraftAtoms" | "balanceVersion", bigint> &
  R<"reservedAtMs" | "expiresAtMs" | "configEpoch", number> &
  R<"organizationId" | "requestId" | "gwId", string> &
  R<"apiKeyId" | "spendWindowKey", string | null> & {
    memberUserId?: string | null | undefined;
  };
export type ReserveResult =
  | {
      status: "OK";
      lease: HoldLease;
      nowMs: number;
      configEpoch: number;
      rateLimit?: U<RateLimitInfo>;
    }
  | {
      status: "REJECT";
      reason: ReserveRejectReason;
      nowMs: number;
      configEpoch: number;
      rateLimit?: U<RateLimitInfo>;
    }
  | { status: "CACHE_MISS" | "STALE_EXPIRY"; nowMs: number; configEpoch: number }
  | { status: "KEY_CACHE_MISS"; windowKey: SpendWindowKey; nowMs: number; configEpoch: number }
  | { status: "MEMBER_CACHE_MISS"; memberUserId: string; nowMs: number; configEpoch: number };
export type SyncSettleRequest = R<"organizationId" | "requestId", string> & {
  orgBalance: HydratedOrgBalance;
  keySpend?: NU<HydratedKeySpend>;
  keySpendWindow?: NU<ApiKeySpendWindow>;
  memberAllocation?: NU<HydratedMemberAllocation>;
  actualCostAtoms?: U<bigint>;
  actualTokens?: U<bigint>;
};
export type SyncSettleResult = R<"released" | "orgUpdated" | "keyUpdated", boolean> & {
  memberUpdated?: boolean | undefined;
};
export type SweepOrphanHoldsResult = R<"orgsScanned" | "holdsSwept", number>;
export type QuotaOrgState = R<
  "availAtoms" | "reservedAtoms" | "overdraftAtoms" | "balanceVersion",
  bigint
> &
  R<"hydratedAsOfMs" | "nextExpiryMs" | "inflight" | "holdsCount", number> & {
    organizationId: string;
    frozenDebt: boolean;
  };
export type QuotaKeySpendState = R<"spentAtoms" | "reservedAtoms" | "spendVersion", bigint> &
  R<"apiKeyId" | "windowKey", string>;
export type QuotaMemberAllocationState = R<
  "allocatedAtoms" | "spentAtoms" | "reservedAtoms" | "allocationVersion",
  bigint
> &
  R<"organizationId" | "userId", string> & {
    expiresAtMs: number;
    revoked: boolean;
  };

export type TopUpHoldOptions = {
  readonly minBalanceAtoms?: U<bigint>;
  readonly spendLimitAtoms?: NU<bigint>;
  readonly nowMs?: U<number>;
};
export type TopUpHoldRejectReason =
  | "HOLD_NOT_FOUND"
  | "ORG_UNHYDRATED"
  | "FROZEN_DEBT"
  | "STALE_EXPIRY"
  | "INSUFFICIENT_BALANCE"
  | "KEY_UNHYDRATED"
  | "KEY_SPEND_LIMIT_EXCEEDED"
  | "MEMBER_UNHYDRATED"
  | "MEMBER_ALLOCATION_EXCEEDED";
export type TopUpHoldResult =
  { status: "OK"; newHoldAtoms: bigint } | { status: "REJECT"; reason: TopUpHoldRejectReason };
export type RenewHoldItem = {
  readonly orgId: string;
  readonly requestId: string;
  readonly ttlMs?: U<number>;
};

export type SubsidyBudgetRequest = {
  readonly mode: "CHECK" | "ALL_OR_NOTHING" | "UP_TO";
  readonly budgetKey: string;
  readonly id: string;
  readonly amountAtoms: bigint;
  readonly maxPerRequestAtoms: bigint;
  readonly maxPerHourAtoms: bigint;
  readonly nowMs: number;
};

export type PendingSettlement = {
  readonly interrupted?: boolean;
  readonly item: SettlementItem;
  readonly recoverAfterMs: number;
};

export type SettlementJournal = {
  record(items: readonly SettlementItem[], recoverAfterMs: number): Promise<void>;
  finalizeHolds?(items: readonly SettlementItem[], recoverAfterMs: number): Promise<void>;
  forget(requestIds: readonly string[]): Promise<void>;
  writeStreams(
    batch: readonly { item: SettlementItem; final: boolean }[],
    recoverAfterMs: number,
  ): Promise<readonly boolean[]>;
  scan(options?: {
    readonly claimDueAt: number;
    readonly onUnreadable: (requestId: string, error: unknown) => void;
  }): AsyncIterable<readonly PendingSettlement[]>;
};

export type KeepHoldRequest = R<"organizationId" | "requestId", string> &
  PR<"apiKeyId" | "spendWindowKey" | "memberUserId", NU<string>> & {
    readonly holdAtoms: bigint;
    readonly actualTokens: bigint;
    readonly ttlMs: number;
  };

export interface QuotaGuard {
  readonly settlementJournal?: SettlementJournal | undefined;
  applySubsidy(req: SubsidyBudgetRequest): Promise<bigint>;
  reserve(req: ReserveRequest): Promise<ReserveResult>;
  countRequest(req: CountRequestInput): Promise<CountRequestResult>;
  shrinkHold(orgId: string, requestId: string, targetAtoms: bigint): Promise<HeldFunds | null>;
  topUpHold(
    orgId: string,
    requestId: string,
    deltaAtoms: bigint,
    opts?: TopUpHoldOptions,
  ): Promise<TopUpHoldResult>;
  renewHoldBatch(items: readonly RenewHoldItem[]): Promise<boolean[]>;
  releaseHold(orgId: string, requestId: string): Promise<boolean>;
  keepHold(req: KeepHoldRequest): Promise<boolean>;
  syncSettleBatch(reqs: readonly SyncSettleRequest[]): Promise<SyncSettleResult[]>;
  syncBalance(snapshot: HydratedOrgBalance): Promise<boolean>;
  hydrateKey(snapshot: HydratedKeySpend, window?: ApiKeySpendWindow): Promise<boolean>;
  syncMemberAllocation(snapshot: HydratedMemberAllocation): Promise<boolean>;
  heartbeat(gwId: string, ttlSec?: number): Promise<void>;
  sweepOrphanHolds(opts?: { readonly deadGraceMs?: U<number> }): Promise<SweepOrphanHoldsResult>;
  publishConfigEpoch(): Promise<number>;
  getConfigEpoch(): Promise<number>;
  revokeKeyTombstone(keyHash: string, ttlSec?: number): Promise<void>;
  clearKeyTombstone(keyHash: string): Promise<void>;
  isKeyRevoked(keyHash: string): Promise<boolean>;
  inspectOrgState(orgId: string): Promise<QuotaOrgState | null>;
  inspectKeySpend(apiKeyId: string, windowKey: string): Promise<QuotaKeySpendState | null>;
  inspectMemberAllocation(
    orgId: string,
    userId: string,
  ): Promise<QuotaMemberAllocationState | null>;
  listActiveHoldOrgs(): Promise<string[]>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export type SettlementItem = R<"requestId" | "organizationId" | "modelId" | "operation", string> &
  PR<"id" | "createdAt", U<string>> &
  PR<"apiKeyId" | "spendWindowKey" | "channelId" | "channelKeyId", NU<string>> &
  PR<"fxRateSnapshot" | "errorCode" | "memberUserId" | "responseId", NU<string>> &
  PR<"inputTokens" | "outputTokens" | "cacheReadTokens" | "reasoningTokens", U<bigint>> &
  PR<
    "cacheWrite5mTokens" | "cacheWrite1hTokens" | "cacheWrite12hTokens" | "mediaUnits",
    U<bigint>
  > & {
    status: UsageChargeStatus;
    customerCurrency: SettlementCurrency;
    customerCostAtoms: bigint;
    supplierCurrency?: U<CurrencyCode>;
    supplierCostAtoms?: U<bigint>;
    supplierCostUsdAtoms?: U<bigint>;
    subsidyAtoms?: U<bigint>;
    pricingSnapshot?: NU<PricingSnapshotSummary>;
    latencyMs?: U<number>;
    ttftMs?: NU<number>;
  };
export type SettlementItemResult = R<
  "subDeductedAtoms" | "grantDeductedAtoms" | "cashDeductedAtoms",
  bigint
> &
  R<"requestId" | "organizationId", string> &
  PR<"error" | "errorCode", U<string>> & {
    chargeId: string | null;
    status: "COMMITTED" | "ALREADY_SETTLED" | "DEFERRED" | "ERROR";
    recoveryPending?: true;
    retryable?: boolean;
    databaseDown?: boolean;
    settledTokens?: bigint;
  };
export type SettlementResult = {
  items: SettlementItemResult[];
  orgSnapshots: Map<string, HydratedOrgBalance>;
  keySpendSnapshots: Map<string, HydratedKeySpend>;
  memberAllocationSnapshots: Map<string, HydratedMemberAllocation>;
};
export type SettlementBatcherOptions = PR<
  | "lanes"
  | "lowLoadFlushMs"
  | "highLoadFlushMs"
  | "highLoadThreshold"
  | "maxBatchSize"
  | "retryWindowMs"
  | "drainRetryMs",
  U<number>
> & { readonly onWalletTiming?: (queuedMs: number, transactionMs: number) => void };
export type SettlementBatcher = {
  readonly pendingCount?: number;
  acceptsAsyncDelivery?: () => boolean;
  submit(
    item: SettlementItem,
    onDurable?: () => void,
    source?: "stream",
  ): Promise<SettlementItemResult>;
  checkpoint(item: SettlementItem): Promise<boolean>;
  databaseReady(): Promise<boolean>;
  drain(): Promise<void>;
};
export type CreditTopupInput = R<"organizationId" | "idempotencyKey", string> &
  PR<"bonusExpiresAt" | "referenceType" | "referenceId", NU<string>> & {
    cashAtoms: bigint;
    bonusAtoms?: U<bigint>;
  };
export type GrantCreditInput = R<"organizationId" | "idempotencyKey", string> &
  PR<"expiresAt" | "referenceType" | "referenceId", NU<string>> & {
    source: WalletGrantSource;
    amountAtoms: bigint;
    txKind?: U<"GRANT_CREDIT" | "REDEEM" | "REFERRAL_REWARD">;
  };
export type ActivateOrResetSubscriptionInput = R<"organizationId" | "planId", string> &
  R<"periodStart" | "periodEnd" | "nextAllowanceResetAt" | "idempotencyKey", string> & {
    allowanceAtoms: bigint;
    externalSubscriptionId?: NU<string>;
    mode?: U<"ACTIVATE" | "RESET">;
    expectedSubscriptionId?: NU<string>;
    expectedResetAt?: NU<string>;
  };
export type CancelOrExpireSubscriptionInput = R<
  "organizationId" | "subscriptionId" | "idempotencyKey",
  string
> & {
  status: "CANCELLED" | "EXPIRED";
};
export type AdminAdjustWalletInput = R<"organizationId" | "reason" | "idempotencyKey", string> &
  PR<"actorUserId" | "ip", NU<string>> & { cashDeltaAtoms: bigint };
export type RevokeWalletGrantInput = R<
  "organizationId" | "grantId" | "reason" | "idempotencyKey",
  string
> &
  PR<"actorUserId" | "ip", NU<string>>;
export type RevokeWalletGrantResult = {
  applied: boolean;
  grantId: string;
  transactionId: string;
  auditLogId: string | null;
  revokedAtoms: bigint;
  snapshot: HydratedOrgBalance;
};
export type RefundUsageChargeInput = R<"chargeId" | "reason" | "idempotencyKey", string> &
  PR<"actorUserId" | "ip", NU<string>> & { amountAtoms: bigint };
export type SwitchOrganizationCurrencyInput = {
  organizationId: string;
  newCurrency: SettlementCurrency;
};
export type SwitchOrganizationCurrencyResult = {
  organizationId: string;
  previousCurrency: SettlementCurrency;
  newCurrency: SettlementCurrency;
  changed: boolean;
  snapshot: HydratedOrgBalance;
};
export type RollupRefreshResult = R<"processedRows" | "upsertedBuckets", number> & {
  watermark: UsageRollupWatermark;
  hasMore: boolean;
};
export type ConservationReport = R<"i1CashDriftAtoms" | "i2GrantDriftAtoms", bigint> &
  R<"i3SubscriptionDriftAtoms" | "i4ChargeDriftAtoms" | "i4RefundDriftAtoms", bigint> &
  R<
    | "i6RedisDriftAtoms"
    | "i6RedisReservedAtoms"
    | "i6KeySpendDriftAtoms"
    | "i6MemberAllocationDriftAtoms",
    bigint
  > &
  R<"i4DuplicateRequestIds" | "i5BoundsViolations" | "i6RedisHoldsCount", number> & {
    ok: boolean;
    violations: string[];
  };
