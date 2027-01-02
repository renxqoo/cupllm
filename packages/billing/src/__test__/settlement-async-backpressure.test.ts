import { describe, expect, jest, test } from "bun:test";
import type { SQL } from "bun";
import { createDatabaseHealthProbe } from "../db-health-probe.ts";
import {
  createMemoryQuotaGuard,
  createSettlementBatcher,
  type QuotaGuard,
  type SettlementItem,
} from "../index.ts";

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
  query?: (sql: string, ids: string[]) => Promise<unknown>;
}): SQL {
  const fn = async (sql: TemplateStringsArray, ids: string[]) =>
    handlers.query ? handlers.query(sql.join("?"), ids) : [];
  return Object.assign(fn, {
    begin: handlers.begin,
    array: (values: unknown[]) => values,
    json: (value: unknown) => value,
  }) as unknown as SQL;
}

function pendingWrites(
  maxBatchSize: number,
  hooks: {
    lowLoadMs?: number;
    coalesceMs?: number;
    recorded?: () => void;
    persist?: (ids: string[]) => Promise<void>;
    finalizeHolds?: () => Promise<void>;
  },
) {
  const wallet = Promise.withResolvers<void>();
  const redis = new Set<string>();
  const postgres = new Set<string>();
  const tx = createMockDb({
    begin: async () => [],
    query: async (sql, ids) => {
      if (sql.includes("FROM public.wallets")) {
        return ids.map((organization_id) => ({
          organization_id,
          currency: "USD",
          cash_atoms: "1000",
          balance_version: "1",
          now_ms: "1000",
        }));
      }
      if (sql.includes("INSERT INTO public.usage_charges")) return { affectedRows: ids.length };
      return [];
    },
  });
  const db = createMockDb({
    begin: async (_, run) => {
      await wallet.promise;
      return run(tx);
    },
    query: async (sql, ids) => {
      if (sql.includes("DELETE FROM public.pending_settlements")) {
        for (const id of ids) postgres.delete(id);
        return [];
      }
      await hooks.persist?.(ids);
      for (const id of ids) postgres.add(id);
      return ids.map((request_id) => ({ request_id }));
    },
  });
  const guard: QuotaGuard = {
    ...createMemoryQuotaGuard(),
    settlementJournal: {
      record: async (items) => {
        for (const item of items) redis.add(item.requestId);
        hooks.recorded?.();
      },
      forget: async (ids) => {
        for (const id of ids) redis.delete(id);
      },
      writeStreams: async (batch) => {
        for (const { item } of batch) redis.add(item.requestId);
        return batch.map(() => true);
      },
      ...(hooks.finalizeHolds ? { finalizeHolds: hooks.finalizeHolds } : {}),
      async *scan() {},
    },
  };
  const batcher = createSettlementBatcher(db, guard, {
    maxBatchSize,
    lanes: 2,
    lowLoadFlushMs: hooks.lowLoadMs ?? 0,
    highLoadFlushMs: hooks.coalesceMs ?? 0,
  });
  return { batcher, wallet, redis, postgres };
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

  test.each([1, 3, 7])(
    "property: delayed final holds cannot block unrelated durable stream prefixes (batch size %i)",
    async (size) => {
      const full = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let busy = 0;
      const { batcher, wallet, redis, postgres } = pendingWrites(size, {
        finalizeHolds: async () => {
          if (++busy === 4) full.resolve();
          await release.promise;
          busy--;
        },
      });
      const receipts: string[] = [];
      const finals = Array.from({ length: 5 * size }, (_, i) => makeItem(i + 1));
      const pending = finals.map((item) =>
        batcher.submit(item, () => receipts.push(item.requestId), "stream"),
      );
      const prefixes = Array.from({ length: size }, (_, i) => makeItem(i + 100));
      try {
        await full.promise;
        const saved = Promise.all(prefixes.map((item) => batcher.checkpoint(item)));
        const result = await Promise.race([
          saved,
          new Promise<null>((r) => setImmediate(() => r(null))),
        ]);
        expect(result).toEqual(prefixes.map(() => true));
        for (const item of prefixes) {
          expect(redis.has(item.requestId)).toBe(true);
          expect(postgres.has(item.requestId)).toBe(true);
        }
        expect(busy).toBe(4);
        expect(receipts).toEqual([]);
      } finally {
        release.resolve();
        wallet.resolve();
        await batcher.drain();
        await Promise.all(pending);
      }
      expect(busy).toBe(0);
      expect(receipts.sort()).toEqual(finals.map((item) => item.requestId).sort());
    },
  );

  test.each([true, false])(
    "property: an acknowledged checkpoint must not wait for a neighboring final hold (final first=%p)",
    async (finalFirst) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { batcher, wallet, redis, postgres } = pendingWrites(2, {
        finalizeHolds: async () => {
          entered.resolve();
          await release.promise;
        },
      });
      wallet.resolve();
      const receipts: string[] = [];
      const checkpoint = () =>
        batcher.checkpoint(makeItem(1)).then((ok) => receipts.push(ok ? "prefix" : "failed"));
      const final = () => batcher.submit(makeItem(2), () => receipts.push("final"), "stream");
      const pending = finalFirst ? [final(), checkpoint()] : [checkpoint(), final()];
      try {
        await entered.promise;
        expect(await batcher.checkpoint(makeItem(3))).toBe(true);
        expect(receipts).toEqual(["prefix"]);
      } finally {
        release.resolve();
        await Promise.all(pending);
        await batcher.drain();
      }
      expect(receipts).toEqual(["prefix", "final"]);
      expect(redis.has(makeItem(2).requestId)).toBe(false);
      expect(postgres.has(makeItem(2).requestId)).toBe(false);
    },
  );

  test.each([1, 2, 4, 7])(
    "property: queued receipts start when the only busy writer finishes before the timer (batch size %i)",
    async (size) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { batcher, wallet, redis, postgres } = pendingWrites(size, {
        coalesceMs: 30_000,
        persist: async () => {
          entered.resolve();
          await release.promise;
        },
      });
      const receipts: string[] = [];
      const submit = (item: SettlementItem) =>
        batcher.submit(item, () => receipts.push(item.requestId));
      const pending = Array.from({ length: size }, (_, i) => submit(makeItem(i + 1)));
      try {
        await entered.promise;
        const next = Array.from({ length: size }, (_, i) => makeItem(size + i + 1));
        pending.push(...next.map(submit));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(redis.size).toBe(size * 2);
        expect(postgres.size).toBe(0);
        expect(receipts).toEqual([]);
        release.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(receipts.sort()).toEqual(Array.from(redis).sort());
        expect(postgres).toEqual(redis);
      } finally {
        release.resolve();
        wallet.resolve();
        await batcher.drain();
        await Promise.all(pending);
      }
    },
  );

  test.each([2, 3, 4, 5, 8, 17])(
    "property: a stalled final write leaves one writer for %i other requests without early receipts",
    async (count) => {
      const entered = Promise.withResolvers<void>();
      const first = Promise.withResolvers<void>();
      const others = Promise.withResolvers<void>();
      const items = Array.from({ length: count + 1 }, (_, i) => ({
        ...makeItem(i + 1),
        organizationId: makeItem(i + 100).requestId,
      }));
      const ids = items.map((item) => item.requestId);
      const receipts: string[] = [];
      let active = 0;
      let peak = 0;
      const { batcher, wallet, redis, postgres } = pendingWrites(1, {
        persist: async (requests) => {
          peak = Math.max(peak, ++active);
          entered.resolve();
          await (requests.includes(ids[0]!) ? first : others).promise;
          active--;
        },
      });
      const submit = (item: SettlementItem) =>
        batcher.submit(item, () => receipts.push(item.requestId));
      const pending = [submit(items[0]!)];
      try {
        await entered.promise;
        pending.push(...items.slice(1).map(submit));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect([...redis].sort()).toEqual(ids);
        expect(postgres.size).toBe(0);
        expect(receipts).toEqual([]);
        others.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(receipts.sort()).toEqual(ids.slice(1));
        expect([...postgres].sort()).toEqual(ids.slice(1));
        expect([...redis].sort()).toEqual(ids);
        expect(peak).toBe(2);
      } finally {
        first.resolve();
        others.resolve();
        wallet.resolve();
        await Promise.all(pending);
        await batcher.drain();
      }
      expect(receipts.sort()).toEqual(ids);
      expect(redis.size).toBe(0);
      expect(postgres.size).toBe(0);
      expect(batcher.pendingCount).toBe(0);
    },
  );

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

test.each([4096, 16384])(
  "property: enqueue %i active stream renewals within a single 100 ms checkpoint interval",
  async (count) => {
    const { batcher, postgres, redis, wallet } = pendingWrites(256, {});
    const items = Array.from({ length: count }, (_, i) => makeItem(i + 1));
    try {
      for (const wave of [items, items.toReversed()]) {
        const start = performance.now();
        const receipts = wave.map((item) => batcher.checkpoint(item));
        const elapsed = performance.now() - start;
        expect((await Promise.all(receipts)).every(Boolean)).toBe(true);
        expect(elapsed).toBeLessThan(100);
        expect(postgres).toEqual(new Set(items.map((item) => item.requestId)));
        expect(redis).toEqual(postgres);
        postgres.clear();
        redis.clear();
      }
    } finally {
      wallet.resolve();
      await batcher.drain();
    }
  },
);

test.each([1, 7, 19])(
  "property: a burst of stream checkpoints cannot monopolize every database connection (batch size %i)",
  async (size) => {
    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const { batcher, wallet, postgres } = pendingWrites(size, {
      persist: async () => {
        active++;
        peak = Math.max(peak, active);
        entered.resolve();
        await blocked.promise;
        active--;
      },
    });
    const items = Array.from({ length: size * 12 + 1 }, (_, i) => makeItem(i + 1));
    const receipts = items.map((item) => batcher.checkpoint(item));
    try {
      await entered.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(peak).toBeLessThanOrEqual(4);
      expect(peak).toBeGreaterThan(1);
      expect(postgres.size).toBe(0);
    } finally {
      blocked.resolve();
      wallet.resolve();
      await batcher.drain();
    }
    expect(await Promise.all(receipts)).toEqual(items.map(() => true));
    expect(postgres).toEqual(new Set(items.map((item) => item.requestId)));
    expect(peak).toBeLessThanOrEqual(4);
  },
);

test.each([1, 3, 8, 15])(
  "property: %i promptly committed charges avoid a second recovery write without granting a Redis-only receipt",
  async (size) => {
    const recorded = Promise.withResolvers<void>();
    const writes: string[] = [];
    const receipts: string[] = [];
    const { batcher, wallet, redis, postgres } = pendingWrites(size, {
      lowLoadMs: 1,
      coalesceMs: 50,
      recorded: recorded.resolve,
      async persist(ids) {
        writes.push(...ids);
      },
    });
    const items = Array.from({ length: size }, (_, i) => ({
      ...makeItem(i + 1),
      id: makeItem(100 + i).requestId,
    }));
    const pending = items.map((item) => batcher.submit(item, () => receipts.push(item.requestId)));
    let draining: Promise<void> | undefined;
    try {
      await recorded.promise;
      draining = batcher.drain();
      expect(redis).toEqual(new Set(items.map((x) => x.requestId)));
      expect(writes).toEqual([]);
      expect(receipts).toEqual([]);
    } finally {
      wallet.resolve();
      await (draining ?? batcher.drain());
    }
    expect((await Promise.all(pending)).map((r) => r.status)).toEqual(items.map(() => "COMMITTED"));
    expect(receipts.sort()).toEqual(items.map((x) => x.requestId).sort());
    expect(writes).toEqual([]);
    expect(postgres.size).toBe(0);
    expect(redis.size).toBe(0);
  },
);

test.each([1, 15, 16, 32, 256])(
  "property: %i charges blocked on the wallet start recovery within 50 ms of journaling and still need their own durable receipts",
  async (size) => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "clearImmediate"] });
    const release = Promise.withResolvers<void>();
    const started: string[] = [];
    const receipts: string[] = [];
    const { batcher, wallet, redis, postgres } = pendingWrites(size, {
      lowLoadMs: 1,
      coalesceMs: 3,
      async persist(ids) {
        started.push(...ids);
        await release.promise;
      },
    });
    const items = Array.from({ length: size }, (_, i) => makeItem(i + 1));
    const ids = items.map((item) => item.requestId);
    const pending = items.map((item) => batcher.submit(item, () => receipts.push(item.requestId)));
    try {
      await jest.advanceTimersByTimeAsync(50);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(redis).toEqual(new Set(ids));
      expect(started.sort()).toEqual(ids);
      expect(receipts).toEqual([]);
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(postgres).toEqual(new Set(ids));
      expect(receipts.sort()).toEqual(ids);
    } finally {
      release.resolve();
      wallet.resolve();
      jest.useRealTimers();
      await batcher.drain();
      await Promise.all(pending);
    }
    expect(receipts.sort()).toEqual(ids);
    expect(redis.size + postgres.size).toBe(0);
  },
);
