import { isPgUnavailable } from "@gateway/db";
import type { SQL } from "bun";
import { createDatabaseHealthProbe } from "./db-health-probe.ts";
import { failedItem, settleChargeBatch } from "./settlement-batch.ts";
import { report } from "./settlement-log.ts";
import {
  claimDueSettlements,
  forgetSettlements,
  RECOVERY_LEASE_MS,
  refuseSettlements,
} from "./settlement-recovery.ts";
import {
  createSettlementRecorder,
  type FinalRecordHandle,
  type Recording,
} from "./settlement-recorder.ts";
import { keepHolds, REFUSED_RETRY_MS, syncSettled } from "./settlement-sync.ts";
import * as B from "./types.ts";
import { createCoalescingWriteQueue, createDebouncedIdQueue } from "./write-queue.ts";

const DATABASE_PROBE_MS = 1_000;
const PAID_STATUSES: ReadonlySet<B.SettlementItemResult["status"]> = new Set([
  "COMMITTED",
  "ALREADY_SETTLED",
]);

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
  queuedAt: number;
  submittedAtMs: number;
  item: B.SettlementItem;
  recording: Promise<Recording>;
  recHandle: FinalRecordHandle | undefined;
  onDurable: (() => void) | undefined;
  attempts: number;
  retryUntilMs: number;
  resolve: (result: B.SettlementItemResult) => void;
  reject: (error: unknown) => void;
};

type SettlementLane = {
  queue: BatchEntry[];
  retries: Map<BatchEntry, ReturnType<typeof setTimeout>>;
  timer: ReturnType<typeof setTimeout> | null;
  highArmed: boolean;
  activeRun: Promise<void> | null;
  syncing?: Promise<void>;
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
  const idleMergeMax = Math.min(maxBatchSize, 32);
  const retryWindowMs = Math.max(0, Math.trunc(options?.retryWindowMs ?? 300_000));
  const drainRetryMs = Math.max(0, Math.trunc(options?.drainRetryMs ?? 5_000));
  const maxAsyncPending = Math.max(1024, maxBatchSize * laneCount);
  const journal = quotaGuard?.settlementJournal;
  const journaling = new Set<Promise<void>>();
  const checkpointedIds = new Map<string, number>();
  let nextCheckpointSweep = 0;
  const dbProbe = createDatabaseHealthProbe(db, DATABASE_PROBE_MS);
  let pendingCount = 0;

  const lanes: SettlementLane[] = Array.from({ length: laneCount }, () => ({
    queue: [],
    retries: new Map(),
    timer: null,
    highArmed: false,
    activeRun: null,
  }));

  let idleCeilingTimer: ReturnType<typeof setTimeout> | null = null;
  let idleWaveTarget = 0;
  let parallelHoldUntilMs = 0;

  const clearLaneTimer = (lane: SettlementLane) => {
    clearTimeout(lane.timer ?? undefined);
    lane.timer = null;
    lane.highArmed = false;
  };
  const stopIdleTimer = () => {
    if (idleCeilingTimer) {
      clearTimeout(idleCeilingTimer);
      idleCeilingTimer = null;
    }
  };
  const stopAllTimers = () => {
    stopIdleTimer();
    for (const lane of lanes) clearLaneTimer(lane);
  };
  const totalQueued = () => {
    let sum = 0;
    for (let i = 0; i < lanes.length; i++) sum += lanes[i]!.queue.length;
    return sum;
  };
  const allLanesIdle = () => lanes.every((lane) => !lane.activeRun);
  const canIdleMerge = (total: number) =>
    laneCount > 1 && total <= idleMergeMax && Date.now() >= parallelHoldUntilMs;

  const dispatchReadyLanes = () => {
    if (allLanesIdle()) {
      const total = totalQueued();
      if (total === 0) return stopAllTimers();
      if (canIdleMerge(total)) {
        stopAllTimers();
        return startMerged();
      }
    }
    stopIdleTimer();
    for (const lane of lanes) {
      if (!lane.activeRun && lane.queue.length > 0) startSingleLane(lane);
    }
  };

  const scheduleSingleLane = (lane: SettlementLane) => {
    if (lane.activeRun || !lane.queue.length) return clearLaneTimer(lane);
    if (lane.queue.length >= maxBatchSize) return startSingleLane(lane);
    const isHighLoad = lane.queue.length >= highLoadThreshold;
    if (lane.timer && (lane.highArmed || !isHighLoad || highLoadFlushMs === lowLoadFlushMs)) return;
    const windowMs = isHighLoad ? highLoadFlushMs : lowLoadFlushMs;
    const elapsed = performance.now() - lane.queue[0]!.queuedAt;
    if (windowMs > 0 && elapsed >= windowMs) return startSingleLane(lane);
    clearLaneTimer(lane);
    lane.highArmed = isHighLoad;
    lane.timer = setTimeout(
      () => startSingleLane(lane),
      Math.max(0, Math.ceil(windowMs - elapsed)),
    );
  };

  const schedule = (target?: SettlementLane) => {
    if (allLanesIdle()) {
      const total = totalQueued();
      if (total === 0) return stopAllTimers();
      if (canIdleMerge(total)) {
        const triggerAt = idleWaveTarget >= highLoadThreshold ? idleWaveTarget : 0;
        if (
          total === maxBatchSize ||
          (triggerAt > 0 && total >= triggerAt && target?.queue.length !== total)
        ) {
          stopIdleTimer();
          dispatchReadyLanes();
          return;
        }
        if (!idleCeilingTimer) {
          const now = performance.now();
          let oldest = now;
          for (const lane of lanes) oldest = Math.min(oldest, lane.queue[0]?.queuedAt ?? now);
          const delay = lowLoadFlushMs - (now - oldest);
          if (lowLoadFlushMs > 0 && delay <= 0) return dispatchReadyLanes();
          idleCeilingTimer = setTimeout(
            () => {
              idleCeilingTimer = null;
              stopIdleTimer();
              const queued = totalQueued();
              if (queued > 0 && queued <= idleMergeMax) {
                idleWaveTarget = queued >= highLoadThreshold ? queued : 0;
              }
              dispatchReadyLanes();
            },
            Math.max(0, Math.ceil(delay)),
          );
        }
        return;
      }
      if (total > idleMergeMax) {
        if (total >= maxBatchSize || target?.queue.length !== total) return dispatchReadyLanes();
        if (idleCeilingTimer) return;
      }
    }
    stopIdleTimer();
    if (target) scheduleSingleLane(target);
    else for (const lane of lanes) scheduleSingleLane(lane);
  };

  const requeueEntry = (lane: SettlementLane, entry: BatchEntry) => {
    clearTimeout(lane.retries.get(entry));
    lane.retries.delete(entry);
    entry.queuedAt = performance.now();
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
        schedule(lane);
      }, delayMs),
    );
    return true;
  };

  const trackBackground = (work: Promise<void>) => {
    const tracked = work
      .catch((error: unknown) => report(db, { code: "settlement_recovery_failed", error }))
      .finally(() => journaling.delete(tracked));
    journaling.add(tracked);
  };

  const recorder = createSettlementRecorder({
    db,
    journal,
    dbProbe,
    maxBatchSize,
    lowLoadFlushMs,
    highLoadFlushMs,
    track: trackBackground,
  });

  const keepRecorded = async (entries: readonly BatchEntry[], delayMs: number) => {
    const charges = entries.filter((entry) => entry.item.status === "SETTLED");
    const retained = new Set<BatchEntry>();
    if (!charges.length) return retained;
    for (const entry of charges) recorder.expedite(entry.recHandle);
    recorder.flush();
    await Promise.all(charges.map((entry) => entry.recording));
    const renew = async (batch: readonly BatchEntry[]) => {
      const states = await recorder.recordBatch(
        batch.map(({ item }) => item),
        delayMs,
      );
      for (const [i, entry] of batch.entries()) {
        const prior = await entry.recording;
        const next = states[i]!;
        if (prior === "none" && next === "none") continue;
        retained.add(entry);
        if (prior === "durable" || next === "none") continue;
        entry.recording = Promise.resolve(next);
        if (next === "durable") entry.onDurable?.();
      }
    };
    await renew(charges);
    const missing = charges.filter((entry) => !retained.has(entry));
    if (missing.length) await renew(missing);
    return retained;
  };

  const redisCleanupQueue = createDebouncedIdQueue({
    maxBatchSize,
    delayMs: lowLoadFlushMs === 0 ? 0 : Math.min(Math.max(highLoadFlushMs, 15), 25),
    track: trackBackground,
    flushIds: (ids) => (journal ? journal.forget(ids) : Promise.resolve()),
  });

  const fullCleanupQueue = createCoalescingWriteQueue<string>({
    maxBatchSize,
    initialDelayMs: Math.min(highLoadFlushMs, 10),
    coalesceDelayMs: Math.min(highLoadFlushMs, 10),
    maxConcurrent: 1,
    track: trackBackground,
    write: (ids) => (journal ? forgetSettlements(db, journal, ids) : Promise.resolve()),
  });

  const forgetRecorded = (entries: readonly BatchEntry[]) => {
    const charges = entries.filter((entry) => entry.item.status === "SETTLED");
    if (!journal || charges.length === 0) return;
    trackBackground(
      Promise.all(charges.map((entry) => entry.recording)).then((states) => {
        const redisOnly: string[] = [];
        const full: string[] = [];
        const now = Date.now();
        for (let i = 0; i < charges.length; i++) {
          const state = states[i]!;
          const entry = charges[i]!;
          const reqId = entry.item.requestId;
          const hadCheckpoint = checkpointedIds.delete(reqId);
          if (
            hadCheckpoint ||
            state === "durable" ||
            state === "redis_pg" ||
            now >= entry.submittedAtMs + RECOVERY_LEASE_MS - 5_000
          ) {
            full.push(reqId);
          } else {
            redisOnly.push(reqId);
          }
        }
        if (redisOnly.length > 0) redisCleanupQueue.pushMany(redisOnly);
        for (const id of full) fullCleanupQueue.push(id);
      }),
    );
  };

  const processBatch = async (group: readonly SettlementLane[], batch: BatchEntry[]) => {
    try {
      const items = batch.map((entry) => entry.item);
      let oldestQueuedAt = 0;
      if (options?.onWalletTiming) {
        oldestQueuedAt = batch[0]!.queuedAt;
        for (let i = 1; i < batch.length; i++) {
          if (batch[i]!.queuedAt < oldestQueuedAt) oldestQueuedAt = batch[i]!.queuedAt;
        }
      }
      const walletStart = options?.onWalletTiming ? performance.now() : 0;
      const settlement = await settleChargeBatch(db, items);
      if (options?.onWalletTiming) {
        try {
          options.onWalletTiming(walletStart - oldestQueuedAt, performance.now() - walletStart);
        } catch {}
      }
      dbProbe.markFromResults(settlement.items);
      let paid = 0;
      for (const [index, result] of settlement.items.entries()) {
        if (!PAID_STATUSES.has(result.status)) continue;
        paid++;
        const entry = batch[index]!;
        if (journal) recorder.markCommitted(entry.recHandle);
        if (result.status === "COMMITTED" && entry.item.id === result.chargeId) entry.onDurable?.();
      }
      const priorSyncs = new Set<Promise<void>>();
      for (const lane of group) {
        if (lane.syncing) {
          priorSyncs.add(lane.syncing);
          delete lane.syncing;
        }
      }
      if (priorSyncs.size) await Promise.all(priorSyncs);
      if (paid === batch.length) {
        const complete = (synced: boolean) => {
          if (synced) forgetRecorded(batch);
          for (const [idx, entry] of batch.entries()) entry.resolve(settlement.items[idx]!);
        };
        if (!quotaGuard) complete(false);
        else {
          const syncing = syncSettled(db, quotaGuard, items, settlement.items, settlement)
            .then(complete)
            .catch((error: unknown) => {
              for (const entry of batch) entry.reject(error);
            })
            .finally(() => {
              for (const lane of group) {
                if (lane.syncing === syncing) delete lane.syncing;
              }
            });
          for (const lane of group) lane.syncing = syncing;
          trackBackground(syncing);
        }
        return;
      }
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
        const homeLane = lanes[hashLane(entry.item.organizationId, laneCount)]!;
        if (waiting.has(entry) && retryEntryLater(homeLane, entry)) {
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
        entry.resolve(
          (await entry.recording) === "durable"
            ? { ...result, status: "DEFERRED", chargeId: entry.item.id ?? null }
            : { ...result, status: "ERROR", chargeId: null, recoveryPending: true },
        );
      }
    } catch (error) {
      if (isPgUnavailable(error)) {
        dbProbe.markFromResults([{ databaseDown: true }]);
      }
      for (const entry of batch) {
        if (journal) recorder.expedite(entry.recHandle);
        entry.reject(error);
      }
      if (journal) recorder.flush();
    }
  };

  const startMerged = () => {
    if (!allLanesIdle()) return;
    const touched = lanes.filter((lane) => lane.queue.length > 0);
    const batch = touched.flatMap((lane) => lane.queue.splice(0));
    if (batch.length >= highLoadThreshold) idleWaveTarget = Math.max(idleWaveTarget, batch.length);
    const run = processBatch(touched, batch).finally(() => {
      for (const lane of touched) lane.activeRun = null;
      const remaining = totalQueued();
      if (remaining > idleMergeMax) return dispatchReadyLanes();
      if (remaining > 0 && batch.length + remaining >= highLoadThreshold) {
        idleWaveTarget = Math.max(idleWaveTarget, Math.min(idleMergeMax, batch.length + remaining));
      }
      if (
        remaining &&
        (lowLoadFlushMs === 0 || remaining >= Math.max(highLoadThreshold, idleWaveTarget))
      ) {
        dispatchReadyLanes();
      } else schedule();
    });
    for (const lane of touched) lane.activeRun = run;
  };

  const startSingleLane = (lane: SettlementLane) => {
    if (lane.activeRun || !lane.queue.length) return;
    clearLaneTimer(lane);
    const run = (async () => {
      for (;;) {
        const total = totalQueued();
        if (total > idleMergeMax && total > lane.queue.length && lane.queue.length)
          parallelHoldUntilMs = Date.now() + 2_000;
        const batch = lane.queue.splice(0, maxBatchSize);
        if (!batch.length) break;
        await processBatch([lane], batch);
        if (lowLoadFlushMs > 0 && lane.queue.length < highLoadThreshold) break;
      }
    })().finally(() => {
      lane.activeRun = null;
      schedule();
    });
    lane.activeRun = run;
  };

  return {
    get pendingCount() {
      return pendingCount;
    },
    acceptsAsyncDelivery: () => !dbProbe.isDown() && pendingCount < maxAsyncPending,
    databaseReady: () => dbProbe.ready(),
    checkpoint: async (item) => {
      if (!journal) return false;
      const now = Date.now();
      checkpointedIds.set(item.requestId, now);
      if (checkpointedIds.size > 4096 && now >= nextCheckpointSweep) {
        nextCheckpointSweep = now + RECOVERY_LEASE_MS;
        const cutoff = now - RECOVERY_LEASE_MS;
        for (const [id, ts] of checkpointedIds) {
          if (ts < cutoff) checkpointedIds.delete(id);
        }
      }
      return (await recorder.writeStream(item, false)) === true;
    },
    async submit(item, onDurable, source) {
      const submittedAtMs = Date.now();
      const dated = { ...item, createdAt: item.createdAt ?? new Date(submittedAtMs).toISOString() };
      let notified = false;
      const notifyDurable = onDurable
        ? () => {
            if (notified) return;
            notified = true;
            try {
              onDurable();
            } catch (error) {
              report(db, { code: "settlement_recovery_failed", error });
            }
          }
        : undefined;
      pendingCount += 1;
      try {
        let recording: Promise<Recording>;
        let recHandle: FinalRecordHandle | undefined;
        if (source === "stream") {
          const stored = await recorder.writeStream(dated, true);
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
          recording = Promise.resolve("durable");
        } else if (journal && item.status === "SETTLED") {
          const rec = recorder.recordFinal(dated, notifyDurable);
          recording = rec.promise;
          recHandle = rec.handle;
        } else {
          recording = Promise.resolve("none");
        }
        return await new Promise<B.SettlementItemResult>((resolve, reject) => {
          const lane = lanes[hashLane(item.organizationId, laneCount)]!;
          lane.queue.push({
            queuedAt: performance.now(),
            submittedAtMs,
            item: dated,
            recording,
            recHandle,
            onDurable: notifyDurable,
            attempts: 0,
            retryUntilMs: submittedAtMs + retryWindowMs,
            resolve,
            reject,
          });
          schedule(lane);
          if (source === "stream") notifyDurable?.();
        });
      } finally {
        pendingCount -= 1;
      }
    },
    async drain() {
      const retryUntilMs = Date.now() + drainRetryMs;
      for (;;) {
        recorder.flush();
        stopAllTimers();
        for (const lane of lanes) {
          for (const entry of lane.retries.keys()) {
            entry.retryUntilMs = Math.min(entry.retryUntilMs, retryUntilMs);
            requeueEntry(lane, entry);
          }
        }
        dispatchReadyLanes();
        const activeRuns = new Set<Promise<void>>();
        for (const lane of lanes) {
          if (lane.activeRun) activeRuns.add(lane.activeRun);
        }
        if (!activeRuns.size) {
          await Promise.all(journaling);
          recorder.flush();
          redisCleanupQueue.flush();
          fullCleanupQueue.flush();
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
