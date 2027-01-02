import { extractPgCode, extractPgConstraint, isPgContention, isPgUnavailable } from "@gateway/db";
import type { SQL } from "bun";
import { hydrateKeySpend, hydrateMemberAllocation, hydrateOrgBalance } from "./hydration.ts";
import {
  BatchConflictRetryError,
  type ExistingChargeRow,
  existingChargeResult,
  keySpendId,
  memberAllocationId,
  settleChunkInTx,
} from "./settlement-tx.ts";
import * as B from "./types.ts";

function mergeOrgSnapshot(
  snapshots: Map<string, B.HydratedOrgBalance>,
  candidate: B.HydratedOrgBalance,
): void {
  const current = snapshots.get(candidate.organizationId);
  if (
    !current ||
    candidate.balanceVersion > current.balanceVersion ||
    (candidate.balanceVersion === current.balanceVersion &&
      candidate.hydratedAsOfMs > current.hydratedAsOfMs)
  ) {
    snapshots.set(candidate.organizationId, candidate);
  }
}

export function failedItem(item: B.SettlementItem, error: unknown): B.SettlementItemResult {
  const databaseDown = isPgUnavailable(error);
  const retryable =
    databaseDown || error instanceof BatchConflictRetryError || isPgContention(error);
  return {
    requestId: item.requestId,
    chargeId: null,
    organizationId: item.organizationId,
    status: "ERROR",
    subDeductedAtoms: 0n,
    grantDeductedAtoms: 0n,
    cashDeductedAtoms: 0n,
    errorCode:
      extractPgCode(error) ?? (error instanceof B.BillingError ? error.code : "SETTLEMENT_ERROR"),
    error: error instanceof Error ? error.message : String(error),
    ...(retryable ? { retryable } : {}),
    ...(databaseDown ? { databaseDown } : {}),
  };
}

function failedBatch(chunk: readonly B.SettlementItem[], error: unknown): B.SettlementResult {
  return {
    items: chunk.map((item) => failedItem(item, error)),
    orgSnapshots: new Map(),
    keySpendSnapshots: new Map(),
    memberAllocationSnapshots: new Map(),
  };
}

async function resolveSingleError(
  db: SQL,
  item: B.SettlementItem,
  error: unknown,
): Promise<B.SettlementResult> {
  const orgSnapshots = new Map<string, B.HydratedOrgBalance>();
  const keySpendSnapshots = new Map<string, B.HydratedKeySpend>();
  const memberAllocationSnapshots = new Map<string, B.HydratedMemberAllocation>();
  const pgCode = extractPgCode(error);
  const pgConstraint = extractPgConstraint(error);
  const orgSnap = await hydrateOrgBalance(db, item.organizationId).catch(() => null);
  if (orgSnap) orgSnapshots.set(orgSnap.organizationId, orgSnap);
  if (
    error instanceof BatchConflictRetryError ||
    (pgCode === "23505" && (!pgConstraint || pgConstraint.includes("request_id")))
  ) {
    const [existing]: ExistingChargeRow[] = await db`
      SELECT
        request_id,
        id,
        (input_tokens + output_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens + cache_write_12h_tokens)::text AS settled_tokens,
        sub_deducted_atoms::text,
        grant_deducted_atoms::text,
        cash_deducted_atoms::text
      FROM public.usage_charges
      WHERE request_id = ${item.requestId}::uuid
    `;
    if (existing) {
      const keySpend =
        item.apiKeyId && item.spendWindowKey
          ? await hydrateKeySpend(db, item.apiKeyId, item.spendWindowKey).catch(() => null)
          : null;
      if (keySpend)
        keySpendSnapshots.set(keySpendId(keySpend.apiKeyId, keySpend.windowKey), keySpend);
      const memberAllocation = item.memberUserId
        ? await hydrateMemberAllocation(db, item.organizationId, item.memberUserId).catch(
            () => null,
          )
        : null;
      if (memberAllocation) {
        memberAllocationSnapshots.set(
          memberAllocationId(memberAllocation.organizationId, memberAllocation.userId),
          memberAllocation,
        );
      }
      return {
        items: [existingChargeResult(item, existing)],
        orgSnapshots,
        keySpendSnapshots,
        memberAllocationSnapshots,
      };
    }
  }
  return {
    items: [failedItem(item, error)],
    orgSnapshots,
    keySpendSnapshots,
    memberAllocationSnapshots,
  };
}

async function settleRecursive(
  db: SQL,
  chunk: readonly B.SettlementItem[],
  retries = 0,
): Promise<B.SettlementResult> {
  try {
    return await settleChunkInTx(db, chunk);
  } catch (error) {
    if (extractPgCode(error) === "40001" && retries < 3) {
      return settleRecursive(db, chunk, retries + 1);
    }
    if (
      isPgUnavailable(error) ||
      (isPgContention(error) &&
        chunk.every((item) => item.organizationId === chunk[0]!.organizationId))
    )
      return failedBatch(chunk, error);
    if (chunk.length === 1) {
      return resolveSingleError(db, chunk[0]!, error).catch((resolveErr) =>
        failedBatch(chunk, resolveErr),
      );
    }
    const mid = Math.floor(chunk.length / 2);
    const [left, right] = [
      await settleRecursive(db, chunk.slice(0, mid)),
      await settleRecursive(db, chunk.slice(mid)),
    ];
    for (const orgSnap of right.orgSnapshots.values()) mergeOrgSnapshot(left.orgSnapshots, orgSnap);
    for (const [key, keySnap] of right.keySpendSnapshots) {
      const current = left.keySpendSnapshots.get(key);
      if (!current || keySnap.spendVersion > current.spendVersion) {
        left.keySpendSnapshots.set(key, keySnap);
      }
    }
    for (const [key, memberSnap] of right.memberAllocationSnapshots) {
      const current = left.memberAllocationSnapshots.get(key);
      if (
        !current ||
        memberSnap.allocationVersion > current.allocationVersion ||
        (memberSnap.allocationVersion === current.allocationVersion &&
          memberSnap.revoked &&
          !current.revoked)
      ) {
        left.memberAllocationSnapshots.set(key, memberSnap);
      }
    }
    return {
      items: [...left.items, ...right.items],
      orgSnapshots: left.orgSnapshots,
      keySpendSnapshots: left.keySpendSnapshots,
      memberAllocationSnapshots: left.memberAllocationSnapshots,
    };
  }
}

export async function settleChargeBatch(
  db: SQL,
  items: readonly B.SettlementItem[],
): Promise<B.SettlementResult> {
  if (!items.length) {
    return {
      items: [],
      orgSnapshots: new Map(),
      keySpendSnapshots: new Map(),
      memberAllocationSnapshots: new Map(),
    };
  }
  const seen = new Set<string>();
  const unique = items.filter(
    (item) => !seen.has(item.requestId) && (seen.add(item.requestId), true),
  );
  const settled = await settleRecursive(db, unique);
  if (unique.length === items.length) return settled;
  const firstUsed = new Set<string>();
  const byRequestId = new Map(unique.map((item, idx) => [item.requestId, settled.items[idx]!]));
  return {
    ...settled,
    items: items.map((item) => {
      const result = byRequestId.get(item.requestId)!;
      if (!firstUsed.has(item.requestId)) {
        firstUsed.add(item.requestId);
        return result;
      }
      return {
        ...result,
        status: result.status === "ERROR" ? ("ERROR" as const) : ("ALREADY_SETTLED" as const),
      };
    }),
  };
}
