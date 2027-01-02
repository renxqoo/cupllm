import { fastUuidV7, type WalletTransactionGrantBreakdownItem } from "@gateway/db";
import type { SettlementCurrency } from "@gateway/kernel";
import type { SQL } from "bun";
import { drawFunds, type FundBucket } from "./fund-draw.ts";
import { hydrateKeySpend, readMemberAllocationInTx } from "./hydration.ts";
import {
  commitPricingSnapshotCache,
  preparePricingSnapshots,
  resolveMissingPricingSnapshotsInTx,
  type PreparedPricingSnapshots,
} from "./pricing-snapshot-cache.ts";
import {
  createChargeColumnArrays,
  insertChargesAndCommitLedgerInTx,
  insertUsageChargesInTx,
  pushChargeColumnRow,
  type ChargeColumnArrays,
  type LedgerBatchArrays,
  type MergedSpendRow,
  type SpendDeltaArrays,
} from "./settlement-charges-sql.ts";
import { trySettleSimpleCashOneRtt } from "./settlement-fast-path.ts";
import * as B from "./types.ts";
import type { LockedWallet } from "./wallet-tx-primitives.ts";

export class BatchConflictRetryError extends Error {
  constructor() {
    super("Concurrent usage_charges duplicate");
  }
}

export type ExistingChargeRow = B.StrRow<
  | "request_id"
  | "id"
  | "settled_tokens"
  | "sub_deducted_atoms"
  | "grant_deducted_atoms"
  | "cash_deducted_atoms"
>;

type LockedWalletClockRow = B.StrRow<
  "organization_id" | "cash_atoms" | "balance_version" | "now_ms" | "epoch_min"
> & {
  currency: SettlementCurrency;
  frozen_debt: boolean;
};

type SubscriptionBucketRow = B.StrRow<
  "id" | "organization_id" | "remaining_atoms" | "period_end_ms"
>;

type GrantBucketRow = B.StrRow<"id" | "organization_id" | "remaining_atoms" | "expires_at_ms">;

type MutableFundBucket = FundBucket & {
  init: bigint;
  expiresAtMs: number;
};

type OrgSettlementContext = {
  wallet: LockedWallet;
  initialCashAtoms: bigint;
  initialBalanceVersion: bigint;
  subscription?: MutableFundBucket;
  grants: MutableFundBucket[];
  drawnSubscriptionId: string | null;
  deducted: [subAtoms: bigint, grantAtoms: bigint, cashAtoms: bigint];
  grantDeltas: Map<string, bigint>;
  requestIds: string[];
};

type KeySpendDelta = {
  apiKeyId: string;
  windowKey: string;
  currency: SettlementCurrency;
  delta: bigint;
};

type MemberSpendDelta = {
  organizationId: string;
  userId: string;
  delta: bigint;
};

type LoadedOrgContexts = {
  readonly sortedOrgIds: string[];
  readonly orgContexts: Map<string, OrgSettlementContext>;
  readonly txNowMs: number;
  readonly txEpochMin: string;
};

export const keySpendId = (apiKeyId: string, windowKey: string) => `${apiKeyId}:${windowKey}`;
export const memberAllocationId = (organizationId: string, userId: string) =>
  `${organizationId}:${userId}`;

const uuidArray = (tx: SQL, values: string[]) => tx.array(values, "UUID");

export const existingChargeResult = (
  item: B.SettlementItem,
  existing: ExistingChargeRow,
): B.SettlementItemResult => ({
  requestId: item.requestId,
  chargeId: existing.id,
  organizationId: item.organizationId,
  status: "ALREADY_SETTLED",
  settledTokens: B.toBigInt(existing.settled_tokens, "settled tokens"),
  subDeductedAtoms: B.toBigInt(existing.sub_deducted_atoms, "sub_deducted_atoms"),
  grantDeductedAtoms: B.toBigInt(existing.grant_deducted_atoms, "grant_deducted_atoms"),
  cashDeductedAtoms: B.toBigInt(existing.cash_deducted_atoms, "cash_deducted_atoms"),
});

function buildOrgSnapshot(
  ctx: OrgSettlementContext,
  txNowMs: number,
  useInitial: boolean,
): B.HydratedOrgBalance {
  const cashAtoms = useInitial ? ctx.initialCashAtoms : ctx.wallet.cashAtoms;
  const balanceVersion = useInitial ? ctx.initialBalanceVersion : ctx.wallet.balanceVersion;
  const subRem = ctx.subscription
    ? useInitial
      ? ctx.subscription.init
      : ctx.subscription.rem
    : 0n;
  const subscriptionAtoms = subRem > 0n ? subRem : 0n;
  const nextSubExpiryMs =
    ctx.subscription && subRem > 0n && ctx.subscription.expiresAtMs > 0
      ? ctx.subscription.expiresAtMs
      : 0;
  let grantAtoms = 0n;
  let nextGrantExpiryMs = 0;
  for (const grant of ctx.grants) {
    const remaining = useInitial ? grant.init : grant.rem;
    if (remaining <= 0n) continue;
    grantAtoms += remaining;
    if (
      grant.expiresAtMs > 0 &&
      (nextGrantExpiryMs === 0 || grant.expiresAtMs < nextGrantExpiryMs)
    ) {
      nextGrantExpiryMs = grant.expiresAtMs;
    }
  }
  const nextExpiryMs =
    nextGrantExpiryMs > 0 && nextSubExpiryMs > 0
      ? Math.min(nextGrantExpiryMs, nextSubExpiryMs)
      : nextGrantExpiryMs > 0
        ? nextGrantExpiryMs
        : nextSubExpiryMs;
  const frozenDebt = cashAtoms < 0n;
  const exactAvailAtoms = frozenDebt ? 0n : cashAtoms + grantAtoms + subscriptionAtoms;
  B.assertLuaSafeAtoms(exactAvailAtoms, "exactAvailAtoms");
  return {
    organizationId: ctx.wallet.organizationId,
    currency: ctx.wallet.currency,
    cashAtoms,
    grantAtoms,
    subscriptionAtoms,
    exactAvailAtoms,
    balanceVersion,
    hydratedAsOfMs: txNowMs,
    frozenDebt,
    nextExpiryMs,
  };
}

function validateSettlementChunk(chunk: readonly B.SettlementItem[]): void {
  for (const item of chunk) {
    if (
      item.customerCostAtoms < 0n ||
      (item.supplierCostUsdAtoms ?? 0n) < 0n ||
      (item.supplierCostAtoms ?? 0n) < 0n ||
      (item.subsidyAtoms ?? 0n) < 0n ||
      (item.latencyMs ?? 0) < 0
    ) {
      throw new B.BillingError("INVALID_CHARGE", "Negative charge amount or latency");
    }
  }
}

async function lockAndLoadOrgContextsInTx(
  tx: SQL,
  chunk: readonly B.SettlementItem[],
): Promise<LoadedOrgContexts> {
  const sortedOrgIds = [...new Set(chunk.map((item) => item.organizationId))].sort(B.cmpAsc);
  const orgIdArr = uuidArray(tx, sortedOrgIds);
  const [walletRows, subscriptionRows, grantRows] = await Promise.all([
    tx<LockedWalletClockRow[]>`
      SELECT
        organization_id,
        currency,
        cash_atoms::text,
        balance_version::text,
        frozen_debt,
        CEIL(EXTRACT(EPOCH FROM now()) * 1000)::bigint::text AS now_ms,
        FLOOR(EXTRACT(EPOCH FROM now()) / 60)::bigint::text AS epoch_min
      FROM public.wallets
      WHERE organization_id = ANY(${orgIdArr})
      ORDER BY organization_id ASC
      FOR UPDATE
    `,
    tx<SubscriptionBucketRow[]>`
      SELECT
        id,
        organization_id,
        remaining_atoms::text,
        CEIL(EXTRACT(EPOCH FROM period_end) * 1000)::bigint::text AS period_end_ms
      FROM public.subscriptions
      WHERE organization_id = ANY(${orgIdArr})
        AND status = 'ACTIVE'
        AND remaining_atoms > 0
        AND period_end > now()
      ORDER BY organization_id ASC, id ASC
      FOR UPDATE
    `,
    tx<GrantBucketRow[]>`
      SELECT
        id,
        organization_id,
        remaining_atoms::text,
        CASE
          WHEN expires_at IS NULL THEN '0'
          ELSE CEIL(EXTRACT(EPOCH FROM expires_at) * 1000)::bigint::text
        END AS expires_at_ms
      FROM public.wallet_grants
      WHERE organization_id = ANY(${orgIdArr})
        AND remaining_atoms > 0
        AND (expires_at IS NULL OR expires_at > now())
      ORDER BY organization_id ASC, expires_at ASC NULLS LAST, id ASC
      FOR UPDATE
    `,
  ]);
  const orgContexts = new Map<string, OrgSettlementContext>();
  for (const row of walletRows) {
    const cashAtoms = B.toBigInt(row.cash_atoms, "cash_atoms");
    const balanceVersion = B.toBigInt(row.balance_version, "balance_version");
    orgContexts.set(row.organization_id, {
      wallet: {
        organizationId: row.organization_id,
        currency: row.currency,
        cashAtoms,
        balanceVersion,
        frozenDebt: row.frozen_debt,
      },
      initialCashAtoms: cashAtoms,
      initialBalanceVersion: balanceVersion,
      grants: [],
      drawnSubscriptionId: null,
      deducted: [0n, 0n, 0n],
      grantDeltas: new Map(),
      requestIds: [],
    });
  }
  for (const orgId of sortedOrgIds) {
    if (!orgContexts.has(orgId)) {
      throw new B.BillingError("WALLET_NOT_FOUND", `Wallet missing: ${orgId}`, 404);
    }
  }
  const firstWallet = walletRows[0]!;
  const txNowMs = B.toNum(firstWallet.now_ms, "now_ms");
  const txEpochMin = firstWallet.epoch_min;

  for (const item of chunk) {
    if (orgContexts.get(item.organizationId)!.wallet.currency !== item.customerCurrency) {
      throw new B.BillingError("CURRENCY_MISMATCH", "Currency mismatch", 409);
    }
  }

  for (const row of subscriptionRows) {
    const rem = B.toBigInt(row.remaining_atoms, "remaining_atoms");
    orgContexts.get(row.organization_id)!.subscription = {
      id: row.id,
      rem,
      init: rem,
      expiresAtMs: B.toNum(row.period_end_ms, "period_end_ms"),
    };
  }

  for (const row of grantRows) {
    const rem = B.toBigInt(row.remaining_atoms, "remaining_atoms");
    orgContexts.get(row.organization_id)!.grants.push({
      id: row.id,
      rem,
      init: rem,
      expiresAtMs: B.toNum(row.expires_at_ms, "expires_at_ms"),
    });
  }

  return { sortedOrgIds, orgContexts, txNowMs, txEpochMin };
}

function buildChargeColumnsAndDrawFunds(
  chunk: readonly B.SettlementItem[],
  orgContexts: ReadonlyMap<string, OrgSettlementContext>,
  snapPrep: PreparedPricingSnapshots,
): {
  readonly itemResults: B.SettlementItemResult[];
  readonly chargeCols: ChargeColumnArrays;
  readonly keyDeltas: Map<string, KeySpendDelta>;
  readonly memberDeltas: Map<string, MemberSpendDelta>;
} {
  const itemResults: B.SettlementItemResult[] = Array.from({ length: chunk.length });
  const chargeCols = createChargeColumnArrays();
  const keyDeltas = new Map<string, KeySpendDelta>();
  const memberDeltas = new Map<string, MemberSpendDelta>();

  for (let i = 0; i < chunk.length; i++) {
    const item = chunk[i]!;
    const ctx = orgContexts.get(item.organizationId)!;
    const {
      subAtoms: subDeducted,
      grantAtoms: grantDeducted,
      cashAtoms: cashDeducted,
      grantDraws,
    } = drawFunds(item.customerCostAtoms, ctx.subscription, ctx.grants);
    if (subDeducted > 0n) ctx.drawnSubscriptionId = ctx.subscription!.id;
    for (const { id, atoms } of grantDraws) {
      ctx.grantDeltas.set(id, (ctx.grantDeltas.get(id) ?? 0n) + atoms);
    }
    ctx.deducted[0] += subDeducted;
    ctx.deducted[1] += grantDeducted;
    ctx.deducted[2] += cashDeducted;
    ctx.wallet.cashAtoms -= cashDeducted;
    ctx.requestIds.push(item.requestId);

    if (item.apiKeyId && item.spendWindowKey && item.customerCostAtoms > 0n) {
      const compositeKey = keySpendId(item.apiKeyId, item.spendWindowKey);
      const current = keyDeltas.get(compositeKey);
      if (current) {
        current.delta += item.customerCostAtoms;
      } else {
        keyDeltas.set(compositeKey, {
          apiKeyId: item.apiKeyId,
          windowKey: item.spendWindowKey,
          currency: item.customerCurrency,
          delta: item.customerCostAtoms,
        });
      }
    }
    if (item.memberUserId && item.customerCostAtoms > 0n) {
      const compositeMemberKey = memberAllocationId(item.organizationId, item.memberUserId);
      const current = memberDeltas.get(compositeMemberKey);
      if (current) {
        current.delta += item.customerCostAtoms;
      } else {
        memberDeltas.set(compositeMemberKey, {
          organizationId: item.organizationId,
          userId: item.memberUserId,
          delta: item.customerCostAtoms,
        });
      }
    }

    const chargeId = item.id ?? fastUuidV7();
    const supplierCurrency = item.supplierCurrency ?? "USD";
    const supplierCostUsdAtoms = item.supplierCostUsdAtoms ?? 0n;
    const supplierCostAtoms =
      item.supplierCostAtoms ?? (supplierCurrency === "USD" ? supplierCostUsdAtoms : 0n);
    const digestHex = snapPrep.itemDigests[i];
    const pricingSnapshotId = digestHex ? (snapPrep.resolved.get(digestHex) ?? null) : null;

    pushChargeColumnRow(chargeCols, {
      item,
      chargeId,
      subDeducted,
      grantDeducted,
      cashDeducted,
      supplierCurrency,
      supplierCostAtoms,
      supplierCostUsdAtoms,
      pricingSnapshotId,
    });

    itemResults[i] = {
      requestId: item.requestId,
      chargeId,
      organizationId: item.organizationId,
      status: "COMMITTED",
      subDeductedAtoms: subDeducted,
      grantDeductedAtoms: grantDeducted,
      cashDeductedAtoms: cashDeducted,
    };
  }

  return { itemResults, chargeCols, keyDeltas, memberDeltas };
}

async function recoverDuplicateBatchInTx(
  tx: SQL,
  chunk: readonly B.SettlementItem[],
  sortedOrgIds: readonly string[],
  orgContexts: ReadonlyMap<string, OrgSettlementContext>,
  keyDeltas: ReadonlyMap<string, KeySpendDelta>,
  memberDeltas: ReadonlyMap<string, MemberSpendDelta>,
  txNowMs: number,
): Promise<B.SettlementResult | null> {
  const reqIdArr = uuidArray(
    tx,
    chunk.map((item) => item.requestId),
  );
  const existingRows: ExistingChargeRow[] = await tx`
    SELECT
      request_id,
      id,
      (input_tokens + output_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens + cache_write_12h_tokens)::text AS settled_tokens,
      sub_deducted_atoms::text,
      grant_deducted_atoms::text,
      cash_deducted_atoms::text
    FROM public.usage_charges
    WHERE request_id = ANY(${reqIdArr})
  `;
  const existingByReq = new Map(existingRows.map((row) => [row.request_id, row]));
  if (existingByReq.size !== chunk.length) return null;

  const orgSnapshots = new Map<string, B.HydratedOrgBalance>();
  for (const orgId of sortedOrgIds) {
    orgSnapshots.set(orgId, buildOrgSnapshot(orgContexts.get(orgId)!, txNowMs, true));
  }
  const keySpendSnapshots = new Map<string, B.HydratedKeySpend>();
  for (const [key, delta] of keyDeltas) {
    keySpendSnapshots.set(key, await hydrateKeySpend(tx, delta.apiKeyId, delta.windowKey));
  }
  const memberAllocationSnapshots = new Map<string, B.HydratedMemberAllocation>();
  for (const [key, delta] of memberDeltas) {
    memberAllocationSnapshots.set(
      key,
      await readMemberAllocationInTx(tx, delta.organizationId, delta.userId),
    );
  }
  return {
    items: chunk.map((item) => existingChargeResult(item, existingByReq.get(item.requestId)!)),
    orgSnapshots,
    keySpendSnapshots,
    memberAllocationSnapshots,
  };
}

function buildLedgerBatchArrays(
  sortedOrgIds: readonly string[],
  orgContexts: ReadonlyMap<string, OrgSettlementContext>,
  txEpochMin: string,
): LedgerBatchArrays {
  const dirtySubscriptions = [...orgContexts.values()].flatMap((ctx) =>
    ctx.subscription && ctx.subscription.rem !== ctx.subscription.init ? [ctx.subscription] : [],
  );
  const dirtyGrants = [...orgContexts.values()].flatMap((ctx) =>
    ctx.grants.filter((grant) => grant.rem !== grant.init),
  );
  const walletIds: string[] = [];
  const walletCash: bigint[] = [];
  const walletVersions: bigint[] = [];
  const txIds: string[] = [];
  const txOrgIds: string[] = [];
  const txIdempotencyKeys: string[] = [];
  const txCurrencies: string[] = [];
  const txSubDeltas: bigint[] = [];
  const txGrantDeltas: bigint[] = [];
  const txCashDeltas: bigint[] = [];
  const txGrantBreakdownsJson: string[] = [];
  const txSubIdTexts: string[] = [];
  const txReferenceIds: string[] = [];
  const txBatchCounts: number[] = [];
  const txBatchRequestIds: string[] = [];
  const txBalanceVersions: bigint[] = [];

  for (const orgId of sortedOrgIds) {
    const ctx = orgContexts.get(orgId)!;
    if (ctx.deducted[0] + ctx.deducted[1] + ctx.deducted[2] === 0n) continue;
    ctx.wallet.balanceVersion += 1n;
    walletIds.push(orgId);
    walletCash.push(ctx.wallet.cashAtoms);
    walletVersions.push(ctx.wallet.balanceVersion);

    const grantBreakdown: WalletTransactionGrantBreakdownItem[] = [...ctx.grantDeltas.entries()]
      .sort(([a], [b]) => B.cmpAsc(a, b))
      .map(([grant_id, drawnAtoms]) => ({ grant_id, delta_atoms: `${-drawnAtoms}` }));
    const txId = fastUuidV7();
    txIds.push(txId);
    txOrgIds.push(orgId);
    txIdempotencyKeys.push(`ub:${txEpochMin}:${ctx.drawnSubscriptionId ?? "0"}`);
    txCurrencies.push(ctx.wallet.currency);
    txSubDeltas.push(-ctx.deducted[0]);
    txGrantDeltas.push(-ctx.deducted[1]);
    txCashDeltas.push(-ctx.deducted[2]);
    txGrantBreakdownsJson.push(JSON.stringify(grantBreakdown));
    txSubIdTexts.push(ctx.drawnSubscriptionId ?? "");
    txReferenceIds.push(ctx.requestIds[0] ?? txId);
    txBatchCounts.push(Math.max(1, ctx.requestIds.length));
    txBatchRequestIds.push(ctx.requestIds.slice(0, 50).join(","));
    txBalanceVersions.push(ctx.wallet.balanceVersion);
  }

  return {
    subIds: dirtySubscriptions.map((sub) => sub.id),
    subRemaining: dirtySubscriptions.map((sub) => sub.rem),
    grantIds: dirtyGrants.map((grant) => grant.id),
    grantRemaining: dirtyGrants.map((grant) => grant.rem),
    walletIds,
    walletCash,
    walletVersions,
    txIds,
    txOrgIds,
    txIdempotencyKeys,
    txCurrencies,
    txSubDeltas,
    txGrantDeltas,
    txCashDeltas,
    txGrantBreakdownsJson,
    txSubIdTexts,
    txReferenceIds,
    txBatchCounts,
    txBatchRequestIds,
    txBalanceVersions,
  };
}

async function resolveSpendSnapshotsInTx(
  tx: SQL,
  spendRows: readonly MergedSpendRow[],
  sortedMemberDeltas: readonly MemberSpendDelta[],
): Promise<{
  readonly keySpendSnapshots: Map<string, B.HydratedKeySpend>;
  readonly memberAllocationSnapshots: Map<string, B.HydratedMemberAllocation>;
}> {
  const keySpendSnapshots = new Map<string, B.HydratedKeySpend>();
  const memberAllocationSnapshots = new Map<string, B.HydratedMemberAllocation>();

  for (const row of spendRows) {
    if (row.kind === "K") {
      const snap: B.HydratedKeySpend = {
        apiKeyId: row.id1,
        windowKey: row.id2,
        currency: row.currency,
        spentAtoms: B.toBigInt(row.spent_atoms, "spent_atoms"),
        spendVersion: B.toBigInt(row.version, "spend_version"),
      };
      B.assertLuaSafeAtoms(snap.spentAtoms, "spentAtoms");
      keySpendSnapshots.set(keySpendId(snap.apiKeyId, snap.windowKey), snap);
    } else if (row.kind === "M") {
      const snap: B.HydratedMemberAllocation = {
        organizationId: row.id1,
        userId: row.id2,
        currency: row.currency,
        allocatedAtoms: B.toBigInt(row.allocated_atoms ?? "0", "allocated_atoms"),
        spentAtoms: B.toBigInt(row.spent_atoms, "spent_atoms"),
        allocationVersion: B.toBigInt(row.version, "allocation_version"),
        expiresAtMs: B.toNum(row.expires_at_ms ?? "0", "expires_at_ms"),
        revoked: false,
      };
      B.assertMemberAllocation(snap);
      memberAllocationSnapshots.set(memberAllocationId(snap.organizationId, snap.userId), snap);
    }
  }

  for (const delta of sortedMemberDeltas) {
    const compositeKey = memberAllocationId(delta.organizationId, delta.userId);
    if (!memberAllocationSnapshots.has(compositeKey)) {
      const snap = await readMemberAllocationInTx(tx, delta.organizationId, delta.userId);
      memberAllocationSnapshots.set(compositeKey, snap);
    }
  }

  return { keySpendSnapshots, memberAllocationSnapshots };
}

export async function settleChunkInTx(
  db: SQL,
  chunk: readonly B.SettlementItem[],
): Promise<B.SettlementResult> {
  validateSettlementChunk(chunk);
  const snapPrep = preparePricingSnapshots(db, chunk);
  const fastResult = await trySettleSimpleCashOneRtt(db, chunk, snapPrep);
  if (fastResult) return fastResult;

  let newlyResolvedSnaps: [string, number][] = [];

  const result = await db.begin("isolation level read committed", async (tx) => {
    const { sortedOrgIds, orgContexts, txNowMs, txEpochMin } = await lockAndLoadOrgContextsInTx(
      tx,
      chunk,
    );

    if (snapPrep.missing.size > 0) {
      newlyResolvedSnaps = await resolveMissingPricingSnapshotsInTx(
        tx,
        snapPrep.missing,
        snapPrep.resolved,
      );
    }

    const { itemResults, chargeCols, keyDeltas, memberDeltas } = buildChargeColumnsAndDrawFunds(
      chunk,
      orgContexts,
      snapPrep,
    );

    const ledger = buildLedgerBatchArrays(sortedOrgIds, orgContexts, txEpochMin);
    const sortedMemberDeltas =
      memberDeltas.size > 0
        ? [...memberDeltas.values()].sort(
            (a, b) => B.cmpAsc(a.organizationId, b.organizationId) || B.cmpAsc(a.userId, b.userId),
          )
        : [];
    let inserted: number;
    let spendRows: MergedSpendRow[] = [];
    if (ledger.txIds.length === 0) {
      inserted = await insertUsageChargesInTx(tx, chargeCols);
    } else {
      let spend: SpendDeltaArrays | undefined;
      if (keyDeltas.size > 0 || sortedMemberDeltas.length > 0) {
        const keys = [...keyDeltas.values()];
        spend = {
          keyIds: keys.map((d) => d.apiKeyId),
          keyWindows: keys.map((d) => d.windowKey),
          keyCurrencies: keys.map((d) => d.currency),
          keyAmounts: keys.map((d) => d.delta),
          memOrgIds: sortedMemberDeltas.map((d) => d.organizationId),
          memUserIds: sortedMemberDeltas.map((d) => d.userId),
          memAmounts: sortedMemberDeltas.map((d) => d.delta),
        };
      }
      ({ inserted, spendRows } = await insertChargesAndCommitLedgerInTx(
        tx,
        chunk.length,
        chargeCols,
        ledger,
        spend,
      ));
    }

    if (inserted !== chunk.length) {
      if (inserted === 0) {
        const duplicateResult = await recoverDuplicateBatchInTx(
          tx,
          chunk,
          sortedOrgIds,
          orgContexts,
          keyDeltas,
          memberDeltas,
          txNowMs,
        );
        if (duplicateResult) return duplicateResult;
      }
      throw new BatchConflictRetryError();
    }

    const { keySpendSnapshots, memberAllocationSnapshots } =
      ledger.txIds.length > 0 && (keyDeltas.size > 0 || sortedMemberDeltas.length > 0)
        ? await resolveSpendSnapshotsInTx(tx, spendRows, sortedMemberDeltas)
        : {
            keySpendSnapshots: new Map<string, B.HydratedKeySpend>(),
            memberAllocationSnapshots: new Map<string, B.HydratedMemberAllocation>(),
          };

    const orgSnapshots = new Map<string, B.HydratedOrgBalance>();
    for (const orgId of sortedOrgIds) {
      orgSnapshots.set(orgId, buildOrgSnapshot(orgContexts.get(orgId)!, txNowMs, false));
    }
    return { items: itemResults, orgSnapshots, keySpendSnapshots, memberAllocationSnapshots };
  });

  commitPricingSnapshotCache(db, newlyResolvedSnaps);
  return result;
}
