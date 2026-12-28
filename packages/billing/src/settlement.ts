import { extractPgCode, extractPgConstraint, isPgContention, isPgUnavailable } from "@gateway/db";
import type { SQL } from "bun";
import { createDatabaseHealthProbe } from "./db-health-probe.ts";
import { hydrateKeySpend, hydrateMemberAllocation, hydrateOrgBalance } from "./hydration.ts";
import { report } from "./settlement-log.ts";
import {
  claimDueSettlements,
  forgetSettlements,
  RECOVERY_LEASE_MS,
  refuseSettlements,
  saveFinalBatch,
  saveStreamBatch,
} from "./settlement-recovery.ts";
import { keepHolds, REFUSED_RETRY_MS, syncSettled } from "./settlement-sync.ts";
import {
  BatchConflictRetryError,
  type ExistingChargeRow,
  existingChargeResult,
  keySpendId,
  memberAllocationId,
  settleChunkInTx,
} from "./settlement-tx.ts";
import * as B from "./types.ts";
import { createCoalescingWriteQueue, createDebouncedIdQueue } from "./write-queue.ts";

const DATABASE_PROBE_MS = 1_000;
const PAID_STATUSES: ReadonlySet<B.SettlementItemResult["status"]> = new Set([
  "COMMITTED",
  "ALREADY_SETTLED",
]);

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

function failedItem(item: B.SettlementItem, error: unknown): B.SettlementItemResult {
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

function unavailableResult(chunk: readonly B.SettlementItem[], error: unknown): B.SettlementResult {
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
        (input_tokens + output_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens)::text AS settled_tokens,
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
    if (isPgUnavailable(error)) return unavailableResult(chunk, error);
    if (chunk.length === 1) {
      return resolveSingleError(db, chunk[0]!, error).catch((resolveErr) =>
        unavailableResult(chunk, resolveErr),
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

export type SettlementRecovery = {
  readonly recovered: number;
  readonly refused: number;
};

export async function recoverPendingSettlements(
  db: SQL,
  quotaGuard: B.QuotaGuard,
  nowMs = Date.now(),
): Promise<SettlementRecovery> {
  const journal = quotaGuard.settlementJournal;
  let recovered = 0;
  let refused = 0;
  if (!journal) return { recovered, refused };
  for await (const items of claimDueSettlements(db, journal, nowMs)) {
    const settlement = await settleChargeBatch(db, items);
    const matchingItems = (predicate: (result: B.SettlementItemResult) => boolean) =>
      items.filter((_, idx) => predicate(settlement.items[idx]!));
    const done = matchingItems((result) => result.status !== "ERROR");
    const rejected = matchingItems((result) => result.status === "ERROR" && !result.retryable);
    if (done.length > 0) {
      const results = settlement.items.filter((result) => result.status !== "ERROR");
      if (!(await syncSettled(db, quotaGuard, done, results, settlement))) break;
      await forgetSettlements(
        db,
        journal,
        done.map((item) => item.requestId),
      );
      recovered += done.length;
    }
    if (rejected.length > 0) {
      await refuseSettlements(db, rejected, nowMs + REFUSED_RETRY_MS);
      await journal.record(rejected, nowMs + REFUSED_RETRY_MS);
      await keepHolds(db, quotaGuard, rejected);
      refused += rejected.length;
      for (const [idx, item] of items.entries()) {
        const { status, retryable, errorCode, error } = settlement.items[idx]!;
        if (status === "ERROR" && !retryable) {
          report(db, {
            code: "settlement_refused",
            subject: item.requestId,
            error,
            detail: { error_code: errorCode, item },
          });
        }
      }
    }
    if (done.length + rejected.length < items.length) break;
  }
  return { recovered, refused };
}

function hashLane(orgId: string, laneCount: number): number {
  let hash = 2166136261;
  for (let i = 0; i < orgId.length; i++) hash = Math.imul(hash ^ orgId.charCodeAt(i), 16777619);
  return (hash >>> 0) % laneCount;
}

type BatchEntry = {
  item: B.SettlementItem;
  recording: Promise<boolean>;
  onRecorded: (() => void) | undefined;
  attempts: number;
  retryUntilMs: number;
  resolve: (result: B.SettlementItemResult) => void;
  reject: (error: unknown) => void;
};

type SettlementLane = {
  queue: BatchEntry[];
  retries: Map<BatchEntry, ReturnType<typeof setTimeout>>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  highArmed: boolean;
  armedAtMs: number;
  activeRun: Promise<void> | null;
};

export function createSettlementBatcher(
  db: SQL,
  quotaGuard: B.QuotaGuard | null,
  options?: B.SettlementBatcherOptions,
): B.SettlementBatcher {
  const laneCount = Math.max(1, Math.trunc(options?.lanes ?? 4));
  const lowLoadFlushMs = Math.max(0, Math.trunc(options?.lowLoadFlushMs ?? 1));
  const highLoadFlushMs = Math.max(lowLoadFlushMs, Math.trunc(options?.highLoadFlushMs ?? 3));
  const highLoadThreshold = Math.max(2, Math.trunc(options?.highLoadThreshold ?? 16));
  const maxBatchSize = Math.max(1, Math.trunc(options?.maxBatchSize ?? 256));
  const retryWindowMs = Math.max(0, Math.trunc(options?.retryWindowMs ?? 300_000));
  const drainRetryMs = Math.max(0, Math.trunc(options?.drainRetryMs ?? 5_000));
  const maxAsyncPending = Math.max(1024, maxBatchSize * laneCount);
  const journal = quotaGuard?.settlementJournal;
  const journaling = new Set<Promise<void>>();
  const dbProbe = createDatabaseHealthProbe(db, DATABASE_PROBE_MS);
  let pendingCount = 0;

  const lanes: SettlementLane[] = Array.from({ length: laneCount }, () => ({
    queue: [],
    retries: new Map(),
    flushTimer: null,
    highArmed: false,
    armedAtMs: 0,
    activeRun: null,
  }));

  const stopFlushTimer = (lane: SettlementLane) => {
    if (lane.flushTimer) {
      clearTimeout(lane.flushTimer);
      lane.flushTimer = null;
    }
    lane.highArmed = false;
  };

  const armFlushTimer = (lane: SettlementLane, delayMs: number, highArmed: boolean) => {
    lane.highArmed = highArmed;
    lane.flushTimer = setTimeout(() => {
      lane.flushTimer = null;
      lane.highArmed = false;
      startLane(lane);
    }, delayMs);
  };

  const scheduleLane = (lane: SettlementLane) => {
    if (lane.activeRun || !lane.queue.length) return;
    if (lane.queue.length >= maxBatchSize) {
      stopFlushTimer(lane);
      startLane(lane);
    } else if (!lane.flushTimer) {
      const isHighLoad = lane.queue.length >= highLoadThreshold;
      lane.armedAtMs = Date.now();
      armFlushTimer(lane, isHighLoad ? highLoadFlushMs : lowLoadFlushMs, isHighLoad);
    } else if (
      !lane.highArmed &&
      highLoadFlushMs > lowLoadFlushMs &&
      lane.queue.length >= highLoadThreshold
    ) {
      clearTimeout(lane.flushTimer);
      const elapsed = Date.now() - lane.armedAtMs;
      const remaining = Math.max(1, highLoadFlushMs - elapsed);
      armFlushTimer(lane, remaining, true);
    }
  };

  const requeueEntry = (lane: SettlementLane, entry: BatchEntry) => {
    clearTimeout(lane.retries.get(entry));
    lane.retries.delete(entry);
    lane.queue.push(entry);
  };

  const retryEntryLater = (lane: SettlementLane, entry: BatchEntry): boolean => {
    if (Date.now() >= entry.retryUntilMs) return false;
    entry.attempts += 1;
    const delayMs = Math.min(5_000, 50 * 2 ** Math.min(entry.attempts, 7));
    lane.retries.set(
      entry,
      setTimeout(() => {
        requeueEntry(lane, entry);
        scheduleLane(lane);
      }, delayMs),
    );
    return true;
  };

  const recordBatch = async (
    items: readonly B.SettlementItem[],
    delayMs = RECOVERY_LEASE_MS,
  ): Promise<boolean> => {
    if (!journal) return false;
    const dueMs = Date.now() + delayMs;
    try {
      await journal.record(items, dueMs);
    } catch {
      return false;
    }
    try {
      await saveFinalBatch(db, items, dueMs, delayMs === REFUSED_RETRY_MS);
    } catch (error) {
      if (isPgUnavailable(error)) {
        dbProbe.markFromResults([{ databaseDown: true }]);
      } else {
        report(db, { code: "settlement_recovery_failed", error });
      }
    }
    return true;
  };

  const keepRecorded = async (
    entries: readonly BatchEntry[],
    delayMs: number,
  ): Promise<ReadonlySet<BatchEntry>> => {
    const charges = entries.filter((entry) => entry.item.status === "SETTLED");
    if (charges.length === 0) return new Set();
    const items = charges.map((entry) => entry.item);
    const renewing = recordBatch(items, delayMs);
    const recordedBefore = await Promise.all(charges.map((entry) => entry.recording));
    const renewed = (await renewing) || (await recordBatch(items, delayMs));
    const recorded = charges.filter((_, idx) => renewed || recordedBefore[idx]);
    for (const [idx, entry] of charges.entries()) {
      if (!renewed || recordedBefore[idx]) continue;
      entry.recording = Promise.resolve(true);
      entry.onRecorded?.();
    }
    return new Set(recorded);
  };

  const trackBackground = (work: Promise<void>) => {
    const tracked = work
      .catch((error: unknown) => report(db, { code: "settlement_recovery_failed", error }))
      .finally(() => journaling.delete(tracked));
    journaling.add(tracked);
  };

  const coalesceDelayMs = highLoadFlushMs > 0 ? Math.min(2, highLoadFlushMs) : 0;

  const pgFinalWrites = createCoalescingWriteQueue<{
    item: B.SettlementItem;
    dueMs: number;
    resolve: (stored: boolean) => void;
  }>({
    maxBatchSize: maxBatchSize * 2,
    coalesceDelayMs: highLoadFlushMs,
    singleFlight: true,
    track: trackBackground,
    write: async (batch) => {
      const dueMs = batch[batch.length - 1]!.dueMs;
      try {
        await saveFinalBatch(
          db,
          batch.map((entry) => entry.item),
          dueMs,
          false,
        );
      } catch (error) {
        if (isPgUnavailable(error)) {
          dbProbe.markFromResults([{ databaseDown: true }]);
        } else {
          report(db, { code: "settlement_recovery_failed", error });
        }
      }
      for (const entry of batch) entry.resolve(true);
    },
  });

  const initialWrites = createCoalescingWriteQueue<{
    item: B.SettlementItem;
    onRedisRecorded: (() => void) | undefined;
    resolve: (stored: boolean) => void;
  }>({
    maxBatchSize,
    coalesceDelayMs: highLoadFlushMs,
    initialDelayMs: lowLoadFlushMs,
    highLoadThreshold: 2,
    track: trackBackground,
    write: async (batch) => {
      if (!journal) {
        for (const entry of batch) entry.resolve(false);
        return;
      }
      const dueMs = Date.now() + RECOVERY_LEASE_MS;
      try {
        await journal.record(
          batch.map((entry) => entry.item),
          dueMs,
        );
      } catch {
        for (const entry of batch) entry.resolve(false);
        return;
      }
      for (const entry of batch) entry.onRedisRecorded?.();
      for (const entry of batch) {
        pgFinalWrites.push({ item: entry.item, dueMs, resolve: entry.resolve });
      }
    },
  });

  const recordFinal = (item: B.SettlementItem, onRedisRecorded?: () => void) =>
    new Promise<boolean>((resolve) => initialWrites.push({ item, onRedisRecorded, resolve }));

  const checkpoints = createCoalescingWriteQueue<{
    item: B.SettlementItem;
    final: boolean;
    resolve: (result: boolean | undefined) => void;
  }>({
    maxBatchSize,
    coalesceDelayMs,
    track: trackBackground,
    write: async (batch) => {
      let stored: readonly boolean[] = [];
      try {
        const dueMs = Date.now() + RECOVERY_LEASE_MS;
        const writable = await journal!.writeStreams(batch, dueMs);
        let saved: ReadonlySet<string>;
        try {
          saved = await saveStreamBatch(
            db,
            batch.filter((_, idx) => writable[idx]),
            dueMs,
          );
        } catch (error) {
          if (isPgUnavailable(error)) {
            dbProbe.markFromResults([{ databaseDown: true }]);
          }
          throw error;
        }
        const confirmedFinals = batch
          .filter((entry, idx) => entry.final && writable[idx] && saved.has(entry.item.requestId))
          .map((entry) => entry.item);
        if (confirmedFinals.length > 0) {
          await journal!.finalizeHolds?.(confirmedFinals, dueMs).catch(() => undefined);
        }
        stored = batch.map(
          (entry, idx) => Boolean(writable[idx]) && saved.has(entry.item.requestId),
        );
      } finally {
        for (const [idx, entry] of batch.entries()) entry.resolve(stored[idx]);
      }
    },
  });

  const writeStream = (item: B.SettlementItem, final: boolean) =>
    new Promise<boolean | undefined>((resolve) => {
      if (!journal) return resolve(undefined);
      checkpoints.push({ item, final, resolve });
    });

  const cleanupQueue = createDebouncedIdQueue({
    maxBatchSize,
    delayMs: Math.min(highLoadFlushMs, 10),
    track: trackBackground,
    flushIds: (ids) => (journal ? forgetSettlements(db, journal, ids) : Promise.resolve()),
  });

  const forgetRecorded = (entries: readonly BatchEntry[]) => {
    const charges = entries.filter((entry) => entry.item.status === "SETTLED");
    if (!journal || charges.length === 0) return;
    trackBackground(
      Promise.all(charges.map((entry) => entry.recording)).then(() => {
        cleanupQueue.pushMany(charges.map(({ item }) => item.requestId));
      }),
    );
  };

  const startLane = (lane: SettlementLane) => {
    if (lane.activeRun || !lane.queue.length) return;
    lane.activeRun = (async () => {
      while (lane.queue.length) {
        const batch = lane.queue.splice(0, maxBatchSize);
        try {
          const settlement = await settleChargeBatch(
            db,
            batch.map((entry) => entry.item),
          );
          dbProbe.markFromResults(settlement.items);
          const failingByRetryable = (retryable: boolean) =>
            batch.filter((_, idx) => {
              const result = settlement.items[idx]!;
              return result.status === "ERROR" && Boolean(result.retryable) === retryable;
            });
          const waiting = await keepRecorded(failingByRetryable(true), RECOVERY_LEASE_MS);
          const refused = await keepRecorded(failingByRetryable(false), REFUSED_RETRY_MS);

          const doneEntries: BatchEntry[] = [];
          const doneResults: B.SettlementItemResult[] = [];
          const keptEntries: {
            readonly entry: BatchEntry;
            readonly result: B.SettlementItemResult;
          }[] = [];
          const retriedEntries: BatchEntry[] = [];

          for (const [idx, entry] of batch.entries()) {
            const result = settlement.items[idx]!;
            if (waiting.has(entry) && retryEntryLater(lane, entry)) {
              retriedEntries.push(entry);
              continue;
            }
            const failure = {
              subject: entry.item.requestId,
              error: result.error,
              detail: { error_code: result.errorCode, item: entry.item },
            };
            if (waiting.has(entry) || refused.has(entry)) {
              report(
                db,
                waiting.has(entry)
                  ? { ...failure, code: "settlement_deferred", subject: entry.item.organizationId }
                  : { ...failure, code: "settlement_refused" },
              );
              keptEntries.push({ entry, result });
              continue;
            }
            if (result.status === "ERROR" && entry.item.status === "SETTLED") {
              report(db, { ...failure, code: "settlement_lost" });
            }
            doneEntries.push(entry);
            doneResults.push(result);
          }

          if (retriedEntries.length > 0) {
            const failure = settlement.items.find((result) => result.retryable)!;
            report(db, {
              code: "settlement_retry",
              error: failure.error,
              detail: { count: retriedEntries.length, error_code: failure.errorCode },
            });
          }

          if (quotaGuard) {
            const doneItems = doneEntries.map((entry) => entry.item);
            const keptItems = keptEntries.map(({ entry }) => entry.item);
            const [synced] = await Promise.all([
              syncSettled(db, quotaGuard, doneItems, doneResults, settlement),
              keepHolds(db, quotaGuard, keptItems),
            ]);
            if (synced) {
              forgetRecorded(
                doneEntries.filter((_, idx) => PAID_STATUSES.has(doneResults[idx]!.status)),
              );
            }
          }

          for (const [idx, entry] of doneEntries.entries()) entry.resolve(doneResults[idx]!);
          for (const { entry, result } of keptEntries) {
            entry.resolve({ ...result, status: "DEFERRED", chargeId: entry.item.id ?? null });
          }
        } catch (error) {
          if (isPgUnavailable(error)) {
            dbProbe.markFromResults([{ databaseDown: true }]);
          }
          for (const entry of batch) entry.reject(error);
        }
      }
    })().finally(() => {
      lane.activeRun = null;
      scheduleLane(lane);
    });
  };

  return {
    get pendingCount() {
      return pendingCount;
    },
    acceptsAsyncDelivery: () => !dbProbe.isDown() && pendingCount < maxAsyncPending,
    databaseReady: () => dbProbe.ready(),
    checkpoint: async (item) => (await writeStream(item, false)) === true,
    async submit(item, onRecorded, source) {
      const dated = { ...item, createdAt: item.createdAt ?? new Date().toISOString() };
      let notified = false;
      const notifyRecorded = onRecorded
        ? () => {
            if (notified) return;
            notified = true;
            onRecorded();
          }
        : undefined;
      pendingCount += 1;
      try {
        let recording: Promise<boolean>;
        if (source === "stream") {
          const stored = await writeStream(dated, true);
          if (!stored) {
            return failedItem(
              dated,
              new B.BillingError(
                stored === false ? "settlement_claimed" : "billing_unavailable",
                "Stream settlement ownership could not be confirmed",
                503,
              ),
            );
          }
          recording = Promise.resolve(true);
        } else {
          recording =
            journal && item.status === "SETTLED"
              ? recordFinal(dated, notifyRecorded)
              : Promise.resolve(false);
        }
        return await new Promise<B.SettlementItemResult>((resolve, reject) => {
          const lane = lanes[hashLane(item.organizationId, laneCount)]!;
          lane.queue.push({
            item: dated,
            recording,
            onRecorded: notifyRecorded,
            attempts: 0,
            retryUntilMs: Date.now() + retryWindowMs,
            resolve,
            reject,
          });
          scheduleLane(lane);
          if (source === "stream") notifyRecorded?.();
        });
      } finally {
        pendingCount -= 1;
      }
    },
    async drain() {
      const retryUntilMs = Date.now() + drainRetryMs;
      for (;;) {
        initialWrites.flush();
        pgFinalWrites.flush();
        checkpoints.flush();
        const activeRuns: Promise<void>[] = [];
        for (const lane of lanes) {
          stopFlushTimer(lane);
          for (const entry of lane.retries.keys()) {
            entry.retryUntilMs = Math.min(entry.retryUntilMs, retryUntilMs);
            requeueEntry(lane, entry);
          }
          startLane(lane);
          if (lane.activeRun) activeRuns.push(lane.activeRun);
        }
        if (!activeRuns.length) {
          await Promise.all(journaling);
          initialWrites.flush();
          pgFinalWrites.flush();
          checkpoints.flush();
          cleanupQueue.flush();
          if (
            journaling.size ||
            lanes.some((lane) => lane.queue.length || lane.activeRun || lane.retries.size)
          ) {
            continue;
          }
          return;
        }
        await Promise.all(activeRuns);
        if (lanes.some((lane) => lane.retries.size > 0)) await Bun.sleep(100);
      }
    },
  };
}
