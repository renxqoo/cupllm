import { extractPgCode, fastUuidV7, nullablePgText } from "@gateway/db";
import { MAX_LUA_SAFE_ATOMS, type SettlementCurrency } from "@gateway/kernel";
import type { SQL } from "bun";
import { types } from "node:util";
import type { PreparedPricingSnapshots } from "./pricing-snapshot-cache.ts";
import * as B from "./types.ts";

type FastPathRow = {
  readonly row_kind: string;
  readonly id1: string;
  readonly id2: string;
  readonly ccy: string;
  readonly v1: string;
  readonly v2: string;
};

type OrgAgg = {
  currency: SettlementCurrency;
  delta: bigint;
  requestIds: string[];
};

type KeyAgg = {
  apiKeyId: string;
  windowKey: string;
  currency: SettlementCurrency;
  delta: bigint;
};

const unsupportedDbs = new WeakSet<object>();

export async function trySettleSimpleCashOneRtt(
  db: SQL,
  chunk: readonly B.SettlementItem[],
  snapPrep: PreparedPricingSnapshots,
): Promise<B.SettlementResult | null> {
  if (
    chunk.length === 0 ||
    snapPrep.missing.size > 0 ||
    typeof db.array !== "function" ||
    typeof db.reserve !== "function" ||
    types.isProxy(db) ||
    unsupportedDbs.has(db)
  ) {
    return null;
  }

  const n = chunk.length;
  const cIds: string[] = [];
  const cReqIds: string[] = [];
  const cCreatedAt: (string | null)[] = [];
  const cOrgIds: string[] = [];
  const cKeyIds: (string | null)[] = [];
  const cModelIds: string[] = [];
  const cChannelIds: (string | null)[] = [];
  const cChannelKeyIds: (string | null)[] = [];
  const cOps: string[] = [];
  const cInTok: string[] = [];
  const cOutTok: string[] = [];
  const cCustCcy: string[] = [];
  const cCustCost: string[] = [];
  const cSupUsd: string[] = [];
  const cSnapIds: (number | null)[] = [];
  const cSpendWk: (string | null)[] = [];
  const cRespIds: (string | null)[] = [];
  const cLatMs: number[] = [];
  const cTtftMs: (number | null)[] = [];
  const itemResults: B.SettlementItemResult[] = [];
  const orgAggs = new Map<string, OrgAgg>();
  const keyAggs = new Map<string, KeyAgg>();

  for (let i = 0; i < n; i++) {
    const item = chunk[i]!;
    const supUsd = item.supplierCostUsdAtoms ?? 0n;
    const supCcy = item.supplierCurrency ?? "USD";
    const supCost = item.supplierCostAtoms ?? (supCcy === "USD" ? supUsd : 0n);
    const digestHex = snapPrep.itemDigests[i];
    const snapId = digestHex ? (snapPrep.resolved.get(digestHex) ?? null) : null;
    if (
      item.status !== "SETTLED" ||
      supCcy !== "USD" ||
      supCost !== supUsd ||
      (item.cacheReadTokens ?? 0n) !== 0n ||
      (item.cacheWrite5mTokens ?? 0n) !== 0n ||
      (item.cacheWrite1hTokens ?? 0n) !== 0n ||
      (item.cacheWrite12hTokens ?? 0n) !== 0n ||
      (item.reasoningTokens ?? 0n) !== 0n ||
      (item.mediaUnits ?? 0n) !== 0n ||
      (item.subsidyAtoms ?? 0n) !== 0n ||
      (item.fxRateSnapshot !== undefined && item.fxRateSnapshot !== null) ||
      (snapId === null && item.pricingSnapshot !== undefined && item.pricingSnapshot !== null) ||
      (item.memberUserId !== undefined && item.memberUserId !== null) ||
      (item.errorCode !== undefined && item.errorCode !== null)
    ) {
      return null;
    }

    let org = orgAggs.get(item.organizationId);
    if (!org) {
      org = { currency: item.customerCurrency, delta: 0n, requestIds: [] };
      orgAggs.set(item.organizationId, org);
    } else if (org.currency !== item.customerCurrency) {
      return null;
    }
    org.delta += item.customerCostAtoms;
    org.requestIds.push(item.requestId);

    if (item.apiKeyId && item.spendWindowKey && item.customerCostAtoms > 0n) {
      const k = `${item.apiKeyId}:${item.spendWindowKey}`;
      const existing = keyAggs.get(k);
      if (existing) {
        existing.delta += item.customerCostAtoms;
      } else {
        keyAggs.set(k, {
          apiKeyId: item.apiKeyId,
          windowKey: item.spendWindowKey,
          currency: item.customerCurrency,
          delta: item.customerCostAtoms,
        });
      }
    }

    const chargeId = item.id ?? fastUuidV7();
    cIds.push(chargeId);
    cReqIds.push(item.requestId);
    cCreatedAt.push(item.createdAt ?? null);
    cOrgIds.push(item.organizationId);
    cKeyIds.push(item.apiKeyId ?? null);
    cModelIds.push(item.modelId);
    cChannelIds.push(item.channelId ?? null);
    cChannelKeyIds.push(item.channelKeyId ?? null);
    cOps.push(item.operation);
    cInTok.push(`${item.inputTokens ?? 0n}`);
    cOutTok.push(`${item.outputTokens ?? 0n}`);
    cCustCcy.push(item.customerCurrency);
    cCustCost.push(`${item.customerCostAtoms}`);
    cSupUsd.push(`${supUsd}`);
    cSnapIds.push(snapId);
    cSpendWk.push(item.spendWindowKey ?? null);
    cRespIds.push(nullablePgText(item.responseId, 256));
    cLatMs.push(Math.trunc(item.latencyMs ?? 0));
    cTtftMs.push(
      item.ttftMs !== null && item.ttftMs !== undefined ? Math.trunc(item.ttftMs) : null,
    );
    itemResults.push({
      requestId: item.requestId,
      chargeId,
      organizationId: item.organizationId,
      status: "COMMITTED",
      subDeductedAtoms: 0n,
      grantDeductedAtoms: 0n,
      cashDeductedAtoms: item.customerCostAtoms,
    });
  }

  const sortedOrgIds = [...orgAggs.keys()].sort(B.cmpAsc);
  const orgCcy: string[] = [];
  const orgDeltas: string[] = [];
  const txIds: string[] = [];
  const txRefIds: string[] = [];
  const txCounts: number[] = [];
  const txReqIds: string[] = [];
  for (let i = 0; i < sortedOrgIds.length; i++) {
    const orgId = sortedOrgIds[i]!;
    const agg = orgAggs.get(orgId)!;
    if (agg.delta <= 0n) return null;
    const txId = fastUuidV7();
    orgCcy.push(agg.currency);
    orgDeltas.push(`${agg.delta}`);
    txIds.push(txId);
    txRefIds.push(agg.requestIds[0] ?? txId);
    txCounts.push(Math.max(1, agg.requestIds.length));
    txReqIds.push(
      agg.requestIds.length <= 50
        ? agg.requestIds.join(",")
        : agg.requestIds.slice(0, 50).join(","),
    );
  }

  const keyIds: string[] = [];
  const keyWindows: string[] = [];
  const keyCcy: string[] = [];
  const keyAmounts: string[] = [];
  for (const agg of keyAggs.values()) {
    keyIds.push(agg.apiKeyId);
    keyWindows.push(agg.windowKey);
    keyCcy.push(agg.currency);
    keyAmounts.push(`${agg.delta}`);
  }

  let rows: FastPathRow[];
  try {
    rows = await db<FastPathRow[]>`
      SELECT row_kind, id1, id2, ccy,
             public.checked_settlement_atoms(v1, ${MAX_LUA_SAFE_ATOMS.toString()}::bigint) AS v1, v2
      FROM public.settle_simple_cash_batch(
        ${n}::integer,
        ${db.array(cIds, "UUID")},
        ${db.array(cReqIds, "UUID")},
        ${db.array(cCreatedAt, "TEXT")},
        ${db.array(cOrgIds, "UUID")},
        ${db.array(cKeyIds, "UUID")},
        ${db.array(cModelIds, "UUID")},
        ${db.array(cChannelIds, "UUID")},
        ${db.array(cChannelKeyIds, "UUID")},
        ${db.array(cOps, "TEXT")},
        ${db.array(cInTok, "BIGINT")},
        ${db.array(cOutTok, "BIGINT")},
        ${db.array(cCustCcy, "TEXT")},
        ${db.array(cCustCost, "BIGINT")},
        ${db.array(cSupUsd, "BIGINT")},
        ${db.array(cSnapIds, "INTEGER")},
        ${db.array(cSpendWk, "TEXT")},
        ${db.array(cRespIds, "TEXT")},
        ${db.array(cLatMs, "INTEGER")},
        ${db.array(cTtftMs, "INTEGER")},
        ${db.array(sortedOrgIds, "UUID")},
        ${db.array(orgCcy, "TEXT")},
        ${db.array(orgDeltas, "BIGINT")},
        ${db.array(txIds, "UUID")},
        ${db.array(txRefIds, "TEXT")},
        ${db.array(txCounts, "INTEGER")},
        ${db.array(txReqIds, "TEXT")},
        ${db.array(keyIds, "UUID")},
        ${db.array(keyWindows, "TEXT")},
        ${db.array(keyCcy, "TEXT")},
        ${db.array(keyAmounts, "BIGINT")}
      )
    `;
  } catch (error) {
    const code = extractPgCode(error);
    if (code === "P0001") return null;
    if (code === "42883" || code === "42501") {
      unsupportedDbs.add(db);
      return null;
    }
    throw error;
  }

  if (!Array.isArray(rows) || rows.length === 0 || rows[0]?.row_kind === "F") {
    return null;
  }

  const orgSnapshots = new Map<string, B.HydratedOrgBalance>();
  const keySpendSnapshots = new Map<string, B.HydratedKeySpend>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.row_kind === "W") {
      const cashAtoms = B.toBigInt(row.v1, "cash_atoms");
      const balanceVersion = B.toBigInt(row.v2, "balance_version");
      const frozenDebt = cashAtoms < 0n;
      const exactAvailAtoms = frozenDebt ? 0n : cashAtoms;
      B.assertLuaSafeAtoms(exactAvailAtoms, "exactAvailAtoms");
      orgSnapshots.set(row.id1, {
        organizationId: row.id1,
        currency: row.ccy as SettlementCurrency,
        cashAtoms,
        grantAtoms: 0n,
        subscriptionAtoms: 0n,
        exactAvailAtoms,
        balanceVersion,
        hydratedAsOfMs: B.toNum(row.id2, "now_ms"),
        frozenDebt,
        nextExpiryMs: 0,
      });
    } else if (row.row_kind === "K") {
      const spentAtoms = B.toBigInt(row.v1, "spent_atoms");
      const spendVersion = B.toBigInt(row.v2, "spend_version");
      B.assertLuaSafeAtoms(spentAtoms, "spentAtoms");
      keySpendSnapshots.set(`${row.id1}:${row.id2}`, {
        apiKeyId: row.id1,
        windowKey: row.id2,
        currency: row.ccy as SettlementCurrency,
        spentAtoms,
        spendVersion,
      });
    }
  }

  return {
    items: itemResults,
    orgSnapshots,
    keySpendSnapshots,
    memberAllocationSnapshots: new Map(),
  };
}
