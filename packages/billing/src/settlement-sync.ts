import type { SQL } from "bun";
import { report } from "./settlement-log.ts";
import { keySpendId, memberAllocationId } from "./settlement-tx.ts";
import type * as B from "./types.ts";

export const REFUSED_RETRY_MS = 3_600_000;
const KEPT_HOLD_TTL_MS = REFUSED_RETRY_MS + 300_000;

export const billedTokens = (item: B.SettlementItem): bigint =>
  (item.inputTokens ?? 0n) +
  (item.outputTokens ?? 0n) +
  (item.cacheReadTokens ?? 0n) +
  (item.cacheWrite5mTokens ?? 0n) +
  (item.cacheWrite1hTokens ?? 0n) +
  (item.cacheWrite12hTokens ?? 0n);

export const keepHolds = (db: SQL, quotaGuard: B.QuotaGuard, items: readonly B.SettlementItem[]) =>
  Promise.all(
    items.map((item) =>
      quotaGuard
        .keepHold({
          organizationId: item.organizationId,
          requestId: item.requestId,
          apiKeyId: item.apiKeyId,
          spendWindowKey: item.spendWindowKey,
          memberUserId: item.memberUserId,
          holdAtoms: item.customerCostAtoms,
          actualTokens: billedTokens(item),
          ttlMs: KEPT_HOLD_TTL_MS,
        })
        .catch((error: unknown) =>
          report(db, {
            code: "hold_keep_failed",
            error,
            detail: { request_id: item.requestId },
          }),
        ),
    ),
  );

export async function syncSettled(
  db: SQL,
  quotaGuard: B.QuotaGuard,
  items: readonly B.SettlementItem[],
  results: readonly B.SettlementItemResult[],
  settlement: B.SettlementResult,
): Promise<boolean> {
  const syncs: B.SyncSettleRequest[] = [];
  const tasks: Promise<unknown>[] = [];
  for (const [index, item] of items.entries()) {
    const itemResult = results[index];
    const orgBalance = settlement.orgSnapshots.get(item.organizationId);
    if (!orgBalance) {
      tasks.push(
        Promise.resolve().then(() => quotaGuard.releaseHold(item.organizationId, item.requestId)),
      );
    } else {
      const keyId =
        item.apiKeyId && item.spendWindowKey ? keySpendId(item.apiKeyId, item.spendWindowKey) : "";
      const memberAllocation = item.memberUserId
        ? settlement.memberAllocationSnapshots.get(
            memberAllocationId(item.organizationId, item.memberUserId),
          )
        : undefined;
      const committed = itemResult?.status === "COMMITTED";
      syncs.push({
        organizationId: item.organizationId,
        requestId: item.requestId,
        orgBalance,
        keySpend: keyId ? (settlement.keySpendSnapshots.get(keyId) ?? null) : null,
        actualCostAtoms: committed ? item.customerCostAtoms : 0n,
        actualTokens: itemResult?.settledTokens ?? (committed ? billedTokens(item) : 0n),
        ...(memberAllocation ? { memberAllocation } : {}),
      });
    }
  }
  if (syncs.length) tasks.push(quotaGuard.syncSettleBatch(syncs));
  const outcomes = await Promise.allSettled(tasks);
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      report(db, { code: "redis_sync_failed", error: outcome.reason });
    }
  }
  return outcomes.every((outcome) => outcome.status === "fulfilled");
}
