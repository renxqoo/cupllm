import { isPgUnavailable } from "@gateway/db";
import type { SQL } from "bun";
import type { DatabaseHealthProbe } from "./db-health-probe.ts";
import { report } from "./settlement-log.ts";
import { RECOVERY_LEASE_MS, savePendingBatch } from "./settlement-recovery.ts";
import { REFUSED_RETRY_MS } from "./settlement-sync.ts";
import type { SettlementItem, SettlementJournal } from "./types.ts";
import { createCoalescingWriteQueue } from "./write-queue.ts";

export type Recording = "none" | "redis" | "redis_pg" | "durable";

export type FinalRecordHandle = {
  committed: boolean;
  expedited: boolean;
  wake: ((urgent: boolean) => void) | undefined;
};

const POST_REDIS_GRACE_MS = 50;

type FinalWrite = {
  item: SettlementItem;
  handle?: FinalRecordHandle;
  resolve: (state: Recording) => void;
};

export function createSettlementRecorder(options: {
  db: SQL;
  journal: SettlementJournal | undefined;
  dbProbe: DatabaseHealthProbe;
  maxBatchSize: number;
  lowLoadFlushMs: number;
  highLoadFlushMs: number;
  track: (work: Promise<void>) => void;
}) {
  const { db, journal, dbProbe, maxBatchSize, highLoadFlushMs, track } = options;
  const coalesceDelayMs = Math.min(2, highLoadFlushMs);
  const postRedisWindowMs = options.lowLoadFlushMs > 0 ? POST_REDIS_GRACE_MS : 0;
  const persist = async (
    entries: Parameters<typeof savePendingBatch>[1],
    mode: "checkpoint" | "final",
  ) => {
    try {
      return await savePendingBatch(db, entries, mode);
    } catch (error) {
      if (isPgUnavailable(error)) dbProbe.markFromResults([{ databaseDown: true }]);
      else report(db, { code: "settlement_recovery_failed", error });
      return undefined;
    }
  };

  function allowWalletCommit(batch: readonly FinalWrite[], windowMs: number) {
    let left = 0;
    for (let i = 0; i < batch.length; i++) {
      const handle = batch[i]!.handle;
      if (!handle) continue;
      if (handle.expedited) return;
      if (!handle.committed) left++;
    }
    if (!left) return;
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(deadline);
        for (let i = 0; i < batch.length; i++) {
          const handle = batch[i]!.handle;
          if (handle && handle.wake === wake) handle.wake = undefined;
        }
        resolve();
      };
      const wake = (urgent: boolean) => {
        if (done) return;
        if (urgent || --left <= 0) finish();
      };
      const deadline = setTimeout(finish, windowMs);
      for (let i = 0; i < batch.length; i++) {
        const handle = batch[i]!.handle;
        if (handle && !handle.committed) handle.wake = wake;
      }
    });
  }

  const pending = createCoalescingWriteQueue<
    FinalWrite & {
      recoverAfterMs: number;
      refused: boolean;
    }
  >({
    maxBatchSize: maxBatchSize * 2,
    coalesceDelayMs: highLoadFlushMs,
    maxConcurrent: 2,
    track,
    write: async (batch) => {
      const outstanding = batch.filter(({ handle }) => !handle?.committed);
      const saved = outstanding.length ? await persist(outstanding, "final") : undefined;
      for (const { item, resolve } of batch) {
        resolve(saved?.has(item) ? "durable" : outstanding.length ? "redis_pg" : "redis");
      }
    },
  });

  const record = async (batch: readonly FinalWrite[], delayMs: number, initial: boolean) => {
    const recoverAfterMs = Date.now() + delayMs;
    try {
      await journal!.record(
        batch.map(({ item }) => item),
        recoverAfterMs,
      );
    } catch {
      for (const entry of batch) entry.resolve("none");
      return;
    }
    if (initial && postRedisWindowMs) {
      await allowWalletCommit(batch, postRedisWindowMs);
    }
    for (const entry of batch) {
      if (initial && entry.handle?.committed) entry.resolve("redis");
      else pending.push({ ...entry, recoverAfterMs, refused: delayMs === REFUSED_RETRY_MS });
    }
  };

  const initial = createCoalescingWriteQueue<FinalWrite>({
    maxBatchSize,
    initialDelayMs: options.lowLoadFlushMs,
    coalesceDelayMs,
    track,
    write: (batch) => record(batch, RECOVERY_LEASE_MS, true),
  });

  type StreamWrite = {
    item: SettlementItem;
    final: boolean;
    resolve: (result: boolean | undefined) => void;
  };

  const holds = createCoalescingWriteQueue<{ finals: StreamWrite[]; recoverAfterMs: number }>({
    maxBatchSize: 1,
    maxConcurrent: 4,
    coalesceDelayMs: 0,
    track,
    write: async (groups) => {
      const { finals, recoverAfterMs } = groups[0]!;
      try {
        await journal!.finalizeHolds?.(
          finals.map(({ item }) => item),
          recoverAfterMs,
        );
      } finally {
        for (const entry of finals) entry.resolve(true);
      }
    },
  });

  const checkpoints = createCoalescingWriteQueue<StreamWrite>({
    maxBatchSize,
    maxConcurrent: 4,
    coalesceDelayMs,
    track,
    write: async (batch) => {
      const recoverAfterMs = Date.now() + RECOVERY_LEASE_MS;
      let stored: boolean[] | undefined;
      try {
        const writable = await journal!.writeStreams(batch, recoverAfterMs);
        const saved = await persist(
          batch.flatMap(({ item, final }, i) =>
            writable[i] ? [{ item, interrupted: !final, recoverAfterMs }] : [],
          ),
          "checkpoint",
        );
        if (saved) stored = batch.map(({ item }, i) => Boolean(writable[i]) && saved.has(item));
      } finally {
        for (const [i, entry] of batch.entries()) {
          if (!entry.final || !stored?.[i]) entry.resolve(stored?.[i]);
        }
      }
      const finals = batch.filter((entry, i) => entry.final && stored?.[i]);
      if (finals.length) holds.push({ finals, recoverAfterMs });
    },
  });

  return {
    recordBatch: async (items: readonly SettlementItem[], delayMs: number) => {
      if (!journal) return items.map(() => "none" as const);
      const batch = items.map((item) => ({ item, ...Promise.withResolvers<Recording>() }));
      await record(batch, delayMs, false);
      return Promise.all(batch.map((entry) => entry.promise));
    },
    markCommitted(handle: FinalRecordHandle | undefined) {
      if (!handle || handle.committed) return;
      handle.committed = true;
      handle.wake?.(false);
    },
    expedite(handle: FinalRecordHandle | undefined) {
      if (!handle || handle.committed || handle.expedited) return;
      handle.expedited = true;
      handle.wake?.(true);
    },
    recordFinal(item: SettlementItem, onDurable?: () => void) {
      const handle: FinalRecordHandle = { committed: false, expedited: false, wake: undefined };
      const promise = new Promise<Recording>((resolve) =>
        initial.push({
          item,
          handle,
          resolve(state) {
            if (state === "durable") onDurable?.();
            resolve(state);
          },
        }),
      );
      return { promise, handle };
    },
    writeStream: (item: SettlementItem, final: boolean) =>
      new Promise<boolean | undefined>((resolve) => {
        if (!journal) return resolve(undefined);
        checkpoints.push({ item, final, resolve });
      }),
    flush() {
      initial.flush();
      pending.flush();
      checkpoints.flush();
      holds.flush();
    },
  };
}
