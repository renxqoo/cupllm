import { describe, expect, jest, test } from "bun:test";
import type { SQL } from "bun";
import {
  createMemoryQuotaGuard,
  createSettlementBatcher,
  settleChargeBatch,
  type QuotaGuard,
  type SettlementItem,
} from "../index.ts";

const MODEL_ID = "00000000-0000-7000-8000-000000000002";

function makeItem(seq: number, orgIndex = 1): SettlementItem {
  return {
    id: `00000000-0000-7000-9000-${String(seq).padStart(12, "0")}`,
    requestId: `00000000-0000-7000-8000-${String(seq).padStart(12, "0")}`,
    organizationId: `00000000-0000-7000-7000-${String(orgIndex).padStart(12, "0")}`,
    modelId: MODEL_ID,
    operation: "chat",
    status: "SETTLED",
    customerCurrency: "USD",
    customerCostAtoms: 100n,
  };
}

function createFakeWalletTx(options?: {
  readonly duplicateRequestIds?: ReadonlySet<string>;
  readonly onInsert?: (ids: readonly string[]) => void;
}): SQL {
  const fn = async (sql: TemplateStringsArray, ...values: unknown[]) => {
    const query = sql.join("?");
    if (query.includes("FROM public.wallets")) {
      const ids = values[0] as string[];
      return ids.map((organization_id) => ({
        organization_id,
        currency: "USD",
        cash_atoms: "10000",
        balance_version: "1",
        frozen_debt: false,
        now_ms: "1797984300000",
        epoch_min: "29966405",
      }));
    }
    if (query.includes("INSERT INTO public.usage_charges")) {
      const reqIds = values[1] as string[];
      options?.onInsert?.(reqIds);
      const inserted = reqIds.filter((id) => !options?.duplicateRequestIds?.has(id)).length;
      if (query.includes("upd_key")) {
        return [
          {
            kind: "C",
            id1: String(inserted),
            id2: "",
            currency: "USD",
            allocated_atoms: null,
            spent_atoms: "0",
            version: "0",
            expires_at_ms: null,
          },
        ];
      }
      return [{ cnt: inserted }];
    }
    if (query.includes("FROM public.usage_charges") && query.includes("request_id")) {
      const reqIds = Array.isArray(values[0]) ? (values[0] as string[]) : [String(values[0])];
      return reqIds
        .filter((id) => options?.duplicateRequestIds?.has(id))
        .map((request_id) => ({
          request_id,
          id: `00000000-0000-7000-a000-${request_id.slice(-12)}`,
          settled_tokens: "20",
          sub_deducted_atoms: "0",
          grant_deducted_atoms: "0",
          cash_deducted_atoms: "100",
        }));
    }
    return [];
  };
  return Object.assign(fn, {
    array: (values: unknown[]) => values,
    json: (value: unknown) => value,
  }) as unknown as SQL;
}

describe("Settlement hot-path optimizations", () => {
  test("fast unary commit records Redis journal while skipping PG pending_settlements writes and deletes", async () => {
    let redisRecords = 0;
    let redisForgets = 0;
    let pgPendingInserts = 0;
    let pgPendingDeletes = 0;
    const tx = createFakeWalletTx();
    const db = Object.assign(
      async (sql: TemplateStringsArray) => {
        const q = sql.join("?");
        if (q.includes("INSERT INTO public.pending_settlements")) pgPendingInserts += 1;
        if (q.includes("DELETE FROM public.pending_settlements")) pgPendingDeletes += 1;
        return [];
      },
      {
        begin: async (_iso: string, run: (t: SQL) => Promise<unknown>) => run(tx),
        array: (v: unknown[]) => v,
        json: (v: unknown) => v,
      },
    ) as unknown as SQL;
    const guard: QuotaGuard = {
      ...createMemoryQuotaGuard(),
      settlementJournal: {
        record: async () => {
          redisRecords += 1;
        },
        forget: async () => {
          redisForgets += 1;
        },
        writeStreams: async (batch) => batch.map(() => true),
        async *scan() {},
      },
    };
    const batcher = createSettlementBatcher(db, guard, {
      lanes: 4,
      lowLoadFlushMs: 1,
      highLoadFlushMs: 3,
      maxBatchSize: 64,
    });
    const durable: string[] = [];
    const items = [makeItem(1, 1), makeItem(2, 2), makeItem(3, 3), makeItem(4, 4)];
    const results = await Promise.all(
      items.map((item) => batcher.submit(item, () => durable.push(item.requestId))),
    );
    await batcher.drain();

    expect(results.map((r) => r.status)).toEqual([
      "COMMITTED",
      "COMMITTED",
      "COMMITTED",
      "COMMITTED",
    ]);
    expect(durable.sort()).toEqual(items.map((i) => i.requestId).sort());
    expect(redisRecords).toBeGreaterThan(0);
    expect(redisForgets).toBeGreaterThan(0);
    expect(pgPendingInserts).toBe(0);
    expect(pgPendingDeletes).toBe(0);
  });

  test("wallet outage immediately expedites durable recovery write without waiting for grace window", async () => {
    const pgPending: string[] = [];
    const redisRecorded: string[] = [];
    const db = Object.assign(
      async (sql: TemplateStringsArray, ids: string[]) => {
        const q = sql.join("?");
        if (q.includes("INSERT INTO public.pending_settlements")) {
          pgPending.push(...ids);
          return ids.map((request_id) => ({ request_id }));
        }
        return [];
      },
      {
        begin: async () => {
          throw Object.assign(new Error("Connection closed"), {
            code: "ERR_POSTGRES_CONNECTION_CLOSED",
          });
        },
        array: (v: unknown[]) => v,
        json: (v: unknown) => v,
      },
    ) as unknown as SQL;
    const guard: QuotaGuard = {
      ...createMemoryQuotaGuard(),
      settlementJournal: {
        record: async (items) => {
          for (const item of items) redisRecorded.push(item.requestId);
        },
        forget: async () => undefined,
        writeStreams: async (batch) => batch.map(() => true),
        async *scan() {},
      },
    };
    const batcher = createSettlementBatcher(db, guard, {
      lanes: 2,
      lowLoadFlushMs: 1,
      highLoadFlushMs: 3,
      retryWindowMs: 0,
    });
    const origError = console.error;
    console.error = () => undefined;
    const started = performance.now();
    let durableAtMs = -1;
    try {
      const item = makeItem(10, 1);
      const res = await batcher.submit(item, () => {
        durableAtMs = performance.now() - started;
      });
      await batcher.drain();
      expect(res.status).toBe("DEFERRED");
      expect(durableAtMs).toBeGreaterThanOrEqual(0);
      expect(durableAtMs).toBeLessThan(120);
      expect(new Set(redisRecorded)).toEqual(new Set([item.requestId]));
      expect(new Set(pgPending)).toEqual(new Set([item.requestId]));
    } finally {
      console.error = origError;
    }
  });

  test("low-load multi-org arrivals merge into one transaction while high-load bursts fan out across lanes", async () => {
    let lowTxCount = 0;
    const lowTx = createFakeWalletTx();
    const lowDb = {
      begin: async (_iso: string, run: (t: SQL) => Promise<unknown>) => {
        lowTxCount += 1;
        return run(lowTx);
      },
    } as unknown as SQL;
    const lowBatcher = createSettlementBatcher(lowDb, null, {
      lanes: 4,
      lowLoadFlushMs: 2,
      highLoadFlushMs: 5,
      highLoadThreshold: 16,
      maxBatchSize: 256,
    });
    const lowItems = Array.from({ length: 8 }, (_, i) => makeItem(100 + i, i + 1));
    const lowResults = await Promise.all(lowItems.map((item) => lowBatcher.submit(item)));
    await lowBatcher.drain();
    expect(lowResults.every((r) => r.status === "COMMITTED")).toBe(true);
    expect(lowTxCount).toBe(1);

    let active = 0;
    let peakActive = 0;
    const gate = Promise.withResolvers<void>();
    let entered = 0;
    const highTx = createFakeWalletTx();
    const highDb = {
      begin: async (_iso: string, run: (t: SQL) => Promise<unknown>) => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        entered += 1;
        if (entered >= 2) gate.resolve();
        await gate.promise;
        try {
          return await run(highTx);
        } finally {
          active -= 1;
        }
      },
    } as unknown as SQL;
    const highBatcher = createSettlementBatcher(highDb, null, {
      lanes: 4,
      lowLoadFlushMs: 1,
      highLoadFlushMs: 3,
      highLoadThreshold: 16,
      maxBatchSize: 256,
    });
    const highItems = Array.from({ length: 80 }, (_, i) => makeItem(200 + i, (i % 16) + 1));
    const highResults = await Promise.all(highItems.map((item) => highBatcher.submit(item)));
    await highBatcher.drain();
    expect(highResults.every((r) => r.status === "COMMITTED")).toBe(true);
    expect(peakActive).toBeGreaterThan(1);
  });

  test.each([1, 8, 16, 32, 33, 256])(
    "property: a full batch of %i charges starts without waiting for the idle timer",
    async (maxBatchSize) => {
      jest.useFakeTimers({ doNotFake: ["setImmediate", "clearImmediate"] });
      const batches: number[] = [];
      const tx = createFakeWalletTx({ onInsert: (ids) => batches.push(ids.length) });
      const db = {
        begin: async (_iso: string, run: (tx: SQL) => Promise<unknown>) => run(tx),
      } as unknown as SQL;
      const batcher = createSettlementBatcher(db, null, {
        lanes: 4,
        lowLoadFlushMs: 5,
        maxBatchSize,
      });
      try {
        const pending = Array.from({ length: maxBatchSize }, (_, i) =>
          batcher.submit({ ...makeItem(i + 1), customerCostAtoms: 1n }),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(batches).toEqual([maxBatchSize]);
        expect((await Promise.all(pending)).every((r) => r.status === "COMMITTED")).toBe(true);
      } finally {
        await batcher.drain();
        jest.useRealTimers();
      }
    },
  );

  test.each([2, 4, 8])(
    "property: bursts within one wallet flush window avoid splitting a single lane across transactions (%i lanes)",
    async (lanes) => {
      jest.useFakeTimers({ doNotFake: ["setImmediate", "clearImmediate"] });
      const batches: number[] = [];
      const tx = createFakeWalletTx({ onInsert: (ids) => batches.push(ids.length) });
      const db = {
        begin: async (_iso: string, run: (tx: SQL) => Promise<unknown>) => run(tx),
      } as unknown as SQL;
      const batcher = createSettlementBatcher(db, null, {
        lanes,
        lowLoadFlushMs: 5,
        highLoadFlushMs: 5,
        maxBatchSize: 256,
      });
      try {
        const sizes = [16, 34, 24, 50, 32, 64, 255, 256];
        let id = 0;
        for (const size of sizes) {
          const pending = Array.from({ length: size }, () =>
            batcher.submit({ ...makeItem(++id), customerCostAtoms: 1n }),
          );
          if (size < 256) await jest.advanceTimersByTimeAsync(5);
          const results = await Promise.all(pending);
          expect(results.every((r) => r.status === "COMMITTED" && r.cashDeductedAtoms === 1n)).toBe(
            true,
          );
        }
        expect(batches).toEqual(sizes);
        const tail = Array.from({ length: 8 }, (_, i) => batcher.submit(makeItem(++id, i + 1)));
        await jest.advanceTimersByTimeAsync(5);
        expect((await Promise.all(tail)).every((r) => r.status === "COMMITTED")).toBe(true);
        expect(batches).toEqual([...sizes, 8]);
      } finally {
        await batcher.drain();
        jest.useRealTimers();
      }
    },
  );

  test.each([1, 2, 4])(
    "property: a charge already queued through a full flush window commits when the wallet unlocks (%i lanes)",
    async (lanes) => {
      jest.useFakeTimers({ doNotFake: ["setImmediate", "clearImmediate"] });
      const unlock = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const tx = createFakeWalletTx();
      const db = {
        begin: async (_iso: string, run: (t: SQL) => Promise<unknown>) => {
          entered.resolve();
          await unlock.promise;
          return run(tx);
        },
      } as unknown as SQL;
      const batcher = createSettlementBatcher(db, null, { lanes, lowLoadFlushMs: 5 });
      try {
        const first = batcher.submit(makeItem(1));
        await jest.advanceTimersByTimeAsync(5);
        await entered.promise;
        const next = batcher.submit(makeItem(2));
        await jest.advanceTimersByTimeAsync(6);
        unlock.resolve();
        expect((await first).status).toBe("COMMITTED");
        const result = await Promise.race([
          next,
          new Promise<null>((resolve) => setImmediate(() => resolve(null))),
        ]);
        expect(result?.status).toBe("COMMITTED");
      } finally {
        unlock.resolve();
        await batcher.drain();
        jest.useRealTimers();
      }
    },
  );

  test.each([2, 4, 8])(
    "property: one stalled wallet cannot block every other organization across %i lanes",
    async (lanes) => {
      const entered = Promise.withResolvers<void>();
      const unlock = Promise.withResolvers<void>();
      const tx = createFakeWalletTx();
      let locked = true;
      const db = {
        begin: async (_iso: string, run: (t: SQL) => Promise<unknown>) => {
          if (locked) {
            locked = false;
            entered.resolve();
            await unlock.promise;
          }
          return run(tx);
        },
      } as unknown as SQL;
      const batcher = createSettlementBatcher(db, null, { lanes });
      const slow = batcher.submit(makeItem(1, 1));
      await entered.promise;
      const others = Array.from({ length: lanes }, (_, i) =>
        batcher.submit(makeItem(i + 2, i + 2)),
      );
      const timeout = AbortSignal.timeout(1000);
      try {
        const first = await Promise.race([
          ...others,
          new Promise<null>((resolve) => timeout.addEventListener("abort", () => resolve(null))),
        ]);
        expect(first?.status).toBe("COMMITTED");
      } finally {
        unlock.resolve();
        await batcher.drain();
      }
      const results = await Promise.all([slow, ...others]);
      expect(results.every((result) => result.status === "COMMITTED")).toBe(true);
      expect(new Set(results.map((result) => result.requestId)).size).toBe(lanes + 1);
    },
  );

  test.each(["55P03", "57014"])(
    "property: a blocked wallet consumes one timeout per batch and retries without duplicate deductions (%s)",
    async (code) => {
      for (const size of [1, 2, 7, 64]) {
        let timeouts = 0;
        let blocked = true;
        const tx = createFakeWalletTx();
        const db = Object.assign(tx, {
          begin: async (_iso: string, run: (tx: SQL) => Promise<unknown>) => {
            if (!blocked) return run(tx);
            timeouts++;
            throw Object.assign(new Error("timeout"), { errno: code });
          },
        });
        const unique = Array.from({ length: size }, (_, i) => makeItem(i + 1));
        const items = [...unique, unique[0]!];
        const failure = await settleChargeBatch(db, items);
        expect(failure.items).toHaveLength(items.length);
        for (const result of failure.items) {
          expect(result).toMatchObject({
            status: "ERROR",
            retryable: true,
            errorCode: code,
            cashDeductedAtoms: 0n,
          });
          expect(result.databaseDown).toBeUndefined();
        }
        expect(timeouts).toBe(1);
        blocked = false;
        const ok = await settleChargeBatch(db, items);
        expect(ok.items.map((r) => r.status)).toEqual([
          ...unique.map(() => "COMMITTED" as const),
          "ALREADY_SETTLED",
        ]);
        expect(ok.orgSnapshots.get(unique[0]!.organizationId)?.cashAtoms).toBe(
          10000n - BigInt(size) * 100n,
        );
      }
    },
  );

  test("merged charge+ledger CTE recovers duplicate batch cleanly as ALREADY_SETTLED without applying wallet delta", async () => {
    const items = [makeItem(301, 1), makeItem(302, 2)];
    const dups = new Set(items.map((item) => item.requestId));
    const tx = createFakeWalletTx({ duplicateRequestIds: dups });
    const db = Object.assign(tx, {
      begin: async (_iso: string, run: (t: SQL) => Promise<unknown>) => run(tx),
    }) as unknown as SQL;
    const res = await settleChargeBatch(db, items);
    expect(res.items.map((r) => r.status)).toEqual(["ALREADY_SETTLED", "ALREADY_SETTLED"]);
    expect(res.orgSnapshots.get(items[0]!.organizationId)?.cashAtoms).toBe(10000n);
    expect(res.orgSnapshots.get(items[0]!.organizationId)?.balanceVersion).toBe(1n);
  });

  test("1-RTT simple cash fast path returns wallet and key spend snapshots and falls back cleanly on F, P0001, 42883, and 42501", async () => {
    const items = [
      {
        ...makeItem(401, 1),
        apiKeyId: "00000000-0000-7000-6000-000000000001",
        spendWindowKey: "2027-01-01",
      },
      makeItem(402, 2),
    ];
    let beginCalls = 0;
    let fastCalls = 0;
    const tx = createFakeWalletTx();

    const makeFastDb = (mode: "ok" | "fallback" | "dup" | "missing_fn" | "denied"): SQL => {
      const fn = async (sql: TemplateStringsArray) => {
        const q = sql.join("?");
        if (!q.includes("public.settle_simple_cash_batch")) return [];
        fastCalls += 1;
        if (mode === "fallback") {
          return [{ row_kind: "F", id1: "", id2: "", ccy: "", v1: "", v2: "" }];
        }
        if (mode === "dup") {
          throw Object.assign(new Error("SETTLE_FALLBACK"), { errno: "P0001" });
        }
        if (mode === "missing_fn") {
          throw Object.assign(new Error("undefined_function"), { errno: "42883" });
        }
        if (mode === "denied") {
          throw Object.assign(new Error("permission_denied"), { errno: "42501" });
        }
        return [
          {
            row_kind: "W",
            id1: items[0]!.organizationId,
            id2: "1797984300000",
            ccy: "USD",
            v1: "9900",
            v2: "2",
          },
          {
            row_kind: "W",
            id1: items[1]!.organizationId,
            id2: "1797984300000",
            ccy: "USD",
            v1: "9900",
            v2: "2",
          },
          {
            row_kind: "K",
            id1: items[0]!.apiKeyId!,
            id2: "2027-01-01",
            ccy: "USD",
            v1: "100",
            v2: "1",
          },
        ];
      };
      return Object.assign(fn, {
        array: (v: unknown[]) => v,
        json: (v: unknown) => v,
        reserve: async () => tx,
        begin: async (_iso: string, run: (t: SQL) => Promise<unknown>) => {
          beginCalls += 1;
          return run(tx);
        },
      }) as unknown as SQL;
    };

    const okRes = await settleChargeBatch(makeFastDb("ok"), items);
    expect(fastCalls).toBe(1);
    expect(beginCalls).toBe(0);
    expect(okRes.items.map((r) => r.status)).toEqual(["COMMITTED", "COMMITTED"]);
    expect(okRes.orgSnapshots.get(items[0]!.organizationId)).toMatchObject({
      cashAtoms: 9900n,
      exactAvailAtoms: 9900n,
      balanceVersion: 2n,
    });
    expect(okRes.keySpendSnapshots.get(`${items[0]!.apiKeyId!}:2027-01-01`)).toMatchObject({
      spentAtoms: 100n,
      spendVersion: 1n,
    });

    const fbRes = await settleChargeBatch(makeFastDb("fallback"), items);
    expect(fbRes.items.map((r) => r.status)).toEqual(["COMMITTED", "COMMITTED"]);
    expect(beginCalls).toBe(1);

    const dupRes = await settleChargeBatch(makeFastDb("dup"), items);
    expect(dupRes.items.map((r) => r.status)).toEqual(["COMMITTED", "COMMITTED"]);
    expect(beginCalls).toBe(2);

    const missingDb = makeFastDb("missing_fn");
    const m1 = await settleChargeBatch(missingDb, items);
    const fastBeforeSecond = fastCalls;
    const m2 = await settleChargeBatch(missingDb, items);
    expect(m1.items.map((r) => r.status)).toEqual(["COMMITTED", "COMMITTED"]);
    expect(m2.items.map((r) => r.status)).toEqual(["COMMITTED", "COMMITTED"]);
    expect(fastCalls).toBe(fastBeforeSecond);
    expect(beginCalls).toBe(4);

    const deniedDb = makeFastDb("denied");
    const d1 = await settleChargeBatch(deniedDb, items);
    const fastBeforeSecondDenied = fastCalls;
    const d2 = await settleChargeBatch(deniedDb, items);
    expect(d1.items.map((r) => r.status)).toEqual(["COMMITTED", "COMMITTED"]);
    expect(d2.items.map((r) => r.status)).toEqual(["COMMITTED", "COMMITTED"]);
    expect(fastCalls).toBe(fastBeforeSecondDenied);
    expect(beginCalls).toBe(6);
  });
});
