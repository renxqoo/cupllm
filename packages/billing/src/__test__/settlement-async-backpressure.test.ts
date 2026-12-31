import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createDatabaseHealthProbe } from "../db-health-probe.ts";
import { createSettlementBatcher, type QuotaGuard, type SettlementItem } from "../index.ts";

const ORG_ID = "00000000-0000-7000-8000-000000000001";
const MODEL_ID = "00000000-0000-7000-8000-000000000002";

function makeItem(seq: number): SettlementItem {
  return {
    requestId: `00000000-0000-7000-8000-${String(seq).padStart(12, "0")}`,
    organizationId: ORG_ID,
    modelId: MODEL_ID,
    operation: "chat",
    status: "SETTLED",
    customerCurrency: "USD",
    customerCostAtoms: 100n,
  };
}

const pgUnavailableError = () =>
  Object.assign(new Error("Connection closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });

function createMockDb(handlers: {
  begin: (isolation: string, run: (tx: SQL) => Promise<unknown>) => Promise<unknown>;
  query?: () => Promise<unknown[]>;
}): SQL {
  const fn = async () => (handlers.query ? handlers.query() : []);
  return Object.assign(fn, {
    begin: handlers.begin,
    array: (values: unknown[]) => values,
    json: (value: unknown) => value,
  }) as unknown as SQL;
}

describe("SettlementBatcher async delivery backpressure", () => {
  test("tracks pendingCount accurately and disables acceptsAsyncDelivery at maxAsyncPending watermark", async () => {
    const releaseTx = Promise.withResolvers<void>();
    const txEntered = Promise.withResolvers<void>();
    const db = createMockDb({
      begin: async () => {
        txEntered.resolve();
        await releaseTx.promise;
        throw new Error("tx_aborted_in_unit_test");
      },
    });
    const batcher = createSettlementBatcher(db, null, {
      lanes: 1,
      maxBatchSize: 16,
      lowLoadFlushMs: 50,
      highLoadFlushMs: 50,
    });

    expect(batcher.pendingCount).toBe(0);
    expect(batcher.acceptsAsyncDelivery?.()).toBe(true);

    const pending: Promise<unknown>[] = [];
    for (let i = 1; i <= 1023; i++) {
      pending.push(batcher.submit(makeItem(i)));
    }
    expect(batcher.pendingCount).toBe(1023);
    expect(batcher.acceptsAsyncDelivery?.()).toBe(true);

    pending.push(batcher.submit(makeItem(1024)));
    expect(batcher.pendingCount).toBe(1024);
    expect(batcher.acceptsAsyncDelivery?.()).toBe(false);

    const origError = console.error;
    console.error = () => undefined;
    try {
      await txEntered.promise;
      releaseTx.resolve();
      await Promise.allSettled(pending);
      await batcher.drain();
    } finally {
      console.error = origError;
    }

    expect(batcher.pendingCount).toBe(0);
    expect(batcher.acceptsAsyncDelivery?.()).toBe(true);
  });

  test("disables acceptsAsyncDelivery when databaseDown is detected and re-enables after databaseReady recovers", async () => {
    let down = true;
    const db = createMockDb({
      begin: async () => {
        if (down) throw pgUnavailableError();
        throw new Error("non_outage_error");
      },
      query: async () => {
        if (down) throw pgUnavailableError();
        return [{ ok: 1 }];
      },
    });
    const batcher = createSettlementBatcher(db, null, {
      lanes: 1,
      lowLoadFlushMs: 1,
      highLoadFlushMs: 1,
      retryWindowMs: 0,
    });

    expect(batcher.acceptsAsyncDelivery?.()).toBe(true);
    const failed = await batcher.submit(makeItem(1));
    expect(failed.status).toBe("ERROR");
    expect(failed.databaseDown).toBe(true);
    expect(batcher.pendingCount).toBe(0);
    expect(batcher.acceptsAsyncDelivery?.()).toBe(false);
    expect(await batcher.databaseReady()).toBe(false);
    expect(batcher.acceptsAsyncDelivery?.()).toBe(false);

    down = false;
    await Bun.sleep(1_050);
    expect(await batcher.databaseReady()).toBe(true);
    expect(batcher.acceptsAsyncDelivery?.()).toBe(true);
    await batcher.drain();
  });

  test("symptom: checkpoint hitting PostgreSQL outage did not trip databaseDown or disable acceptsAsyncDelivery", async () => {
    let down = true;
    const db = createMockDb({
      begin: async () => [],
      query: async () => {
        if (down) throw pgUnavailableError();
        return [{ ok: 1 }];
      },
    });
    const quotaGuard = {
      settlementJournal: {
        record: async () => undefined,
        forget: async () => undefined,
        writeStreams: async (batch: readonly unknown[]) => batch.map(() => true),
        async *scan() {},
      },
    } as unknown as QuotaGuard;

    const batcher = createSettlementBatcher(db, quotaGuard, {
      lanes: 1,
      lowLoadFlushMs: 1,
      highLoadFlushMs: 1,
    });

    const origError = console.error;
    console.error = () => undefined;
    try {
      expect(batcher.acceptsAsyncDelivery?.()).toBe(true);
      expect(await batcher.checkpoint(makeItem(1))).toBe(false);
      expect(batcher.acceptsAsyncDelivery?.()).toBe(false);
      expect(await batcher.databaseReady()).toBe(false);

      down = false;
      await Bun.sleep(1_050);
      expect(await batcher.databaseReady()).toBe(true);
      expect(batcher.acceptsAsyncDelivery?.()).toBe(true);
      await batcher.drain();
    } finally {
      console.error = origError;
    }
  });

  test("symptom: stale concurrent SELECT 1 probe clobbered a fresher databaseDown mark back to healthy", async () => {
    const probeEntered = Promise.withResolvers<void>();
    const probeRelease = Promise.withResolvers<void>();
    const db = createMockDb({
      begin: async () => [],
      query: async () => {
        probeEntered.resolve();
        await probeRelease.promise;
        return [{ ok: 1 }];
      },
    });
    const probe = createDatabaseHealthProbe(db, 1_000);

    probe.markFromResults([{ databaseDown: true }]);
    expect(probe.isDown()).toBe(true);

    const readyPromise = probe.ready();
    await probeEntered.promise;

    probe.markFromResults([{ databaseDown: true }]);
    probeRelease.resolve();

    expect(await readyPromise).toBe(false);
    expect(probe.isDown()).toBe(true);
  });

  test("property: each checkpoint requires its own Redis and PostgreSQL receipts despite unrelated returned IDs", async () => {
    const requests = [makeItem(1), makeItem(2), makeItem(3)];
    for (let redis = 0; redis < 8; redis++) {
      for (let pg = 0; pg < 8; pg++) {
        const accepted = requests.filter((_, i) => pg & (1 << i));
        const db = createMockDb({
          begin: async () => [],
          query: async () =>
            [makeItem(4), ...accepted]
              .reverse()
              .map(({ requestId }) => ({ request_id: requestId })),
        });
        const guard = {
          settlementJournal: {
            writeStreams: async (batch: readonly { item: SettlementItem }[]) =>
              batch.map(({ item }) =>
                Boolean(
                  redis &
                  (1 << requests.findIndex((candidate) => candidate.requestId === item.requestId)),
                ),
              ),
          },
        } as unknown as QuotaGuard;
        const batcher = createSettlementBatcher(db, guard);
        try {
          const result = await Promise.all(requests.map((item) => batcher.checkpoint(item)));
          expect(result, `redis=${redis}, pg=${pg}`).toEqual(
            requests.map((_, i) => Boolean(redis & pg & (1 << i))),
          );
        } finally {
          await batcher.drain();
        }
      }
    }
  });

  test("symptom: drain returned while checkpoints enqueued during drain were still buffered", async () => {
    const firstWriteStarted = Promise.withResolvers<void>();
    const releaseFirstWrite = Promise.withResolvers<void>();
    const writtenIds: string[] = [];
    let calls = 0;

    const db = createMockDb({
      begin: async () => [],
      query: async () => writtenIds.map((request_id) => ({ request_id })),
    });
    const quotaGuard = {
      settlementJournal: {
        record: async () => undefined,
        forget: async () => undefined,
        writeStreams: async (batch: readonly { item: SettlementItem }[]) => {
          calls += 1;
          for (const entry of batch) writtenIds.push(entry.item.requestId);
          if (calls === 1) {
            firstWriteStarted.resolve();
            await releaseFirstWrite.promise;
          }
          return batch.map(() => true);
        },
        async *scan() {},
      },
    } as unknown as QuotaGuard;

    const batcher = createSettlementBatcher(db, quotaGuard, {
      lanes: 1,
      lowLoadFlushMs: 50,
      highLoadFlushMs: 50,
      retryWindowMs: 0,
    });

    const first = batcher.checkpoint(makeItem(1));
    await firstWriteStarted.promise;
    let idsAtDrainEnd: string[] = [];
    const draining = batcher.drain().then(() => {
      idsAtDrainEnd = [...writtenIds];
    });
    const second = batcher.checkpoint(makeItem(2));
    releaseFirstWrite.resolve();
    await draining;
    expect(idsAtDrainEnd).toEqual([makeItem(1).requestId, makeItem(2).requestId]);
    expect(await Promise.all([first, second])).toEqual([true, true]);
  });
});
