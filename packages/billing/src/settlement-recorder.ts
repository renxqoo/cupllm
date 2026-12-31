import { isPgUnavailable } from "@gateway/db";
import type { SQL } from "bun";
import type { DatabaseHealthProbe } from "./db-health-probe.ts";
import { report } from "./settlement-log.ts";
import { RECOVERY_LEASE_MS, savePendingBatch } from "./settlement-recovery.ts";
import { REFUSED_RETRY_MS } from "./settlement-sync.ts";
import type { SettlementItem, SettlementJournal } from "./types.ts";
import { createCoalescingWriteQueue } from "./write-queue.ts";

export type Recording = "none" | "redis" | "durable";

type FinalWrite = {
  item: SettlementItem;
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
  const { db, journal, dbProbe, maxBatchSize, lowLoadFlushMs, highLoadFlushMs, track } = options;
  const coalesceDelayMs = Math.min(2, highLoadFlushMs);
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

  const pending = createCoalescingWriteQueue<
    FinalWrite & {
      recoverAfterMs: number;
      refused: boolean;
    }
  >({
    maxBatchSize: maxBatchSize * 2,
    coalesceDelayMs: highLoadFlushMs,
    singleFlight: true,
    track,
    write: async (batch) => {
      const saved = await persist(batch, "final");
      for (const { item, resolve } of batch) resolve(saved?.has(item) ? "durable" : "redis");
    },
  });

  const recordBatch = async (
    items: readonly SettlementItem[],
    delayMs: number,
  ): Promise<Recording[]> => {
    if (!journal) return items.map(() => "none");
    const recoverAfterMs = Date.now() + delayMs;
    try {
      await journal.record(items, recoverAfterMs);
    } catch {
      return items.map(() => "none");
    }
    return Promise.all(
      items.map(
        (item) =>
          new Promise<Recording>((resolve) => {
            pending.push({ item, recoverAfterMs, refused: delayMs === REFUSED_RETRY_MS, resolve });
          }),
      ),
    );
  };

  const initial = createCoalescingWriteQueue<FinalWrite>({
    maxBatchSize,
    coalesceDelayMs,
    initialDelayMs: lowLoadFlushMs,
    highLoadThreshold: 2,
    track,
    write: async (batch) => {
      const states = await recordBatch(
        batch.map(({ item }) => item),
        RECOVERY_LEASE_MS,
      );
      for (const [i, entry] of batch.entries()) entry.resolve(states[i]!);
    },
  });

  const checkpoints = createCoalescingWriteQueue<{
    item: SettlementItem;
    final: boolean;
    resolve: (result: boolean | undefined) => void;
  }>({
    maxBatchSize,
    coalesceDelayMs,
    track,
    write: async (batch) => {
      let stored: readonly boolean[] = [];
      try {
        const recoverAfterMs = Date.now() + RECOVERY_LEASE_MS;
        const writable = await journal!.writeStreams(batch, recoverAfterMs);
        const saved = await persist(
          batch.flatMap(({ item, final }, i) =>
            writable[i] ? [{ item, interrupted: !final, recoverAfterMs }] : [],
          ),
          "checkpoint",
        );
        if (!saved) return;
        const confirmedFinals = batch
          .filter((entry, idx) => entry.final && writable[idx] && saved.has(entry.item))
          .map((entry) => entry.item);
        if (confirmedFinals.length > 0) {
          await journal!.finalizeHolds?.(confirmedFinals, recoverAfterMs).catch(() => undefined);
        }
        stored = batch.map((entry, idx) => Boolean(writable[idx]) && saved.has(entry.item));
      } finally {
        for (const [idx, entry] of batch.entries()) entry.resolve(stored[idx]);
      }
    },
  });

  return {
    recordBatch,
    recordFinal: (item: SettlementItem) =>
      new Promise<Recording>((resolve) => initial.push({ item, resolve })),
    writeStream: (item: SettlementItem, final: boolean) =>
      new Promise<boolean | undefined>((resolve) => {
        if (!journal) return resolve(undefined);
        checkpoints.push({ item, final, resolve });
      }),
    flush() {
      initial.flush();
      pending.flush();
      checkpoints.flush();
    },
  };
}
