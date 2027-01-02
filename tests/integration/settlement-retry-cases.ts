import { expect, test } from "bun:test";
import { RedisClient, type SQL } from "bun";
import {
  createSettlementBatcher,
  settleChargeBatch,
  reconcileAsyncTaskRefund,
  refundUsageCharge,
  recoverPendingSettlements,
  type QuotaGuard,
  type SettlementItem,
  type SettlementBatcher,
} from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { runOrphanHoldsSweep } from "../../apps/worker/src/orphan-holds-job.ts";
import { waitFor, type startIsolatedPgRedis } from "./v6-test-infra.ts";

async function seedFailedVideo(db: SQL, item: SettlementItem) {
  const taskId = fastUuidV7();
  await db`
    INSERT INTO public.async_tasks (
      id, request_id, charge_id, organization_id, api_key_id, model_public_id, operation,
      upstream_task_id, status, failure_category, refund_eligibility
    ) VALUES (
      ${taskId}::uuid, ${item.requestId}::uuid, ${item.id!}::uuid, ${item.organizationId}::uuid,
      ${item.apiKeyId!}::uuid, 'recovery-model', 'videos', ${taskId}, 'FAILED', 'UPSTREAM_SYSTEM', 'PENDING'
    )
  `;
  return taskId;
}

export async function settleWithWalletLocked(
  db: SQL,
  gateway: SettlementBatcher,
  orgId: string,
  items: readonly SettlementItem[],
) {
  const submitted: ReturnType<typeof gateway.submit>[] = [];
  try {
    await db.begin(async (tx) => {
      await tx`SELECT 1 FROM public.wallets WHERE organization_id=${orgId}::uuid FOR UPDATE`;
      await Promise.all(
        items.map((item) => {
          const ack = Promise.withResolvers<void>();
          const payment = gateway.submit(item, ack.resolve);
          submitted.push(payment);
          return Promise.race([
            ack.promise,
            payment.then(() => {
              throw new Error("Payment ended before the recovery receipt");
            }),
          ]);
        }),
      );
      const rows =
        await tx`SELECT request_id FROM public.pending_settlements WHERE organization_id=${orgId}::uuid AND state='final'`;
      expect(rows.map((r: { request_id: string }) => r.request_id).sort()).toEqual(
        items.map((item) => item.requestId).sort(),
      );
    });
    return await Promise.all(submitted);
  } catch (error) {
    await Promise.allSettled(submitted);
    throw error;
  }
}

export function registerSettlementRetryCases(
  setup: () => Promise<{
    item: SettlementItem;
    charge: object;
    infra: Awaited<ReturnType<typeof startIsolatedPgRedis>>;
    state: () => Promise<{ cash: string; held: bigint | undefined; charges: object[] }>;
    guard: QuotaGuard;
    prefix: string;
    recover: (nowMs: number) => ReturnType<typeof recoverPendingSettlements>;
  }>,
) {
  test("property: one malformed field in a valid journal envelope cannot debit the wallet or block its neighbor", async () => {
    const { item, state, charge, infra, guard, recover, prefix } = await setup();
    const client = new RedisClient(infra.redisUrl);
    const pending = prefix + ":settlements:pending";
    const unreadable = prefix + ":settlements:unreadable";
    const corruptions = [
      [item.modelId, null],
      [item.operation, { value: item.operation }],
      [item.operation, ""],
      [item.status, null],
      [item.customerCurrency, null],
      [item.customerCostAtoms.toString(), "-1"],
      [item.inputTokens!.toString(), "1.5"],
      [item.outputTokens!.toString(), 11],
    ] as const;
    const bad = new Map<string, string>();
    try {
      await guard.settlementJournal!.record([item], 0);
      const valid = String(await client.send("HGET", [pending, item.requestId]));
      for (const [value, replacement] of corruptions) {
        const id = fastUuidV7();
        const copy = valid.replace(item.requestId, id).replace(item.id!, fastUuidV7());
        const raw = copy.replace(JSON.stringify(value), JSON.stringify(replacement));
        expect(raw, value).not.toBe(copy);
        bad.set(id, raw);
        await client.send("HSET", [pending, id, raw]);
      }
      expect(await recover(Date.now())).toEqual({ recovered: 1, refused: 0 });
      expect(await recover(Date.now() + 3_600_001)).toEqual({ recovered: 0, refused: 0 });
      expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
      expect(await client.send("HKEYS", [pending])).toEqual([]);
      for (const [id, raw] of bad) expect(await client.send("HGET", [unreadable, id])).toBe(raw);
    } finally {
      if (bad.size) {
        await client.send("HDEL", [unreadable, ...bad.keys()]);
        await guard.settlementJournal!.forget([...bad.keys()]);
      }
      client.close();
    }
  });

  test.each([1, 2, 4])(
    "a failed video reconciled %i times before its charge arrives receives exactly one refund",
    async (attempts) => {
      const { item, state, infra, guard } = await setup();
      const taskId = await seedFailedVideo(infra.db, item);
      for (let i = 0; i < attempts; i++) {
        const early = await reconcileAsyncTaskRefund(infra.workerDb, guard, taskId);
        expect(early).toMatchObject({ refunded: false, task: { refund_eligibility: "PENDING" } });
      }
      await guard.settlementJournal!.record([item], 0);
      expect(await recoverPendingSettlements(infra.workerDb, guard, Date.now())).toEqual({
        recovered: 1,
        refused: 0,
      });
      expect((await state()).cash).toBe("700");
      const late = await reconcileAsyncTaskRefund(infra.workerDb, guard, taskId);
      expect(late).toMatchObject({
        refundedAtoms: 300n,
        task: { refund_eligibility: "AUTO_REFUNDED" },
      });
      expect(await reconcileAsyncTaskRefund(infra.workerDb, guard, taskId)).toMatchObject({
        refunded: false,
      });
      expect((await state()).cash).toBe("1000");
    },
  );

  test.each(["amount", "charge", "topup"] as const)(
    "a usage refund retry cannot reuse a key for a different %s",
    async (change) => {
      const { item, state, infra, guard } = await setup();
      const other = { ...item, requestId: fastUuidV7(), id: fastUuidV7() };
      const batcher = createSettlementBatcher(infra.gatewayDb, guard);
      const paid = await Promise.all([batcher.submit(item), batcher.submit(other)]);
      await batcher.drain();
      expect(paid.map((r) => r.status)).toEqual(["COMMITTED", "COMMITTED"]);
      const input = {
        chargeId: item.id!,
        amountAtoms: 100n,
        idempotencyKey: "ref-" + item.requestId,
        reason: "test",
      };
      const refund = () => refundUsageCharge(infra.consoleDb, guard, input);
      const results = await Promise.all([refund(), refund(), refund()]);
      expect(results.filter((r) => r.applied)).toHaveLength(1);
      expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
      const different =
        change === "amount"
          ? { amountAtoms: 101n }
          : change === "charge"
            ? { chargeId: other.id! }
            : { idempotencyKey: "topup-" + item.organizationId };
      await expect(
        refundUsageCharge(infra.consoleDb, guard, { ...input, ...different }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
      expect((await state()).cash).toBe("500");
      const rows =
        await infra.db`SELECT refunded_atoms::text AS atoms FROM public.usage_charges WHERE organization_id=${item.organizationId}::uuid ORDER BY refunded_atoms DESC`;
      expect([...rows]).toEqual([{ atoms: "100" }, { atoms: "0" }]);
    },
  );

  test.each(["unavailable", "skipped", "retry", "committed"] as const)(
    "property: Redis loss before wallet commit cannot expose an unconfirmed final (%s)",
    async (mode) => {
      const { item, state, charge, infra, guard, recover } = await setup();
      const failed = Promise.withResolvers<void>();
      const wallet = Promise.withResolvers<void>();
      const lost = () =>
        Object.assign(new Error("Connection closed"), {
          code: "ERR_POSTGRES_CONNECTION_CLOSED",
        });
      const db = new Proxy(infra.gatewayDb, {
        get(target, key) {
          if (key !== "begin") return Reflect.get(target, key);
          return async (...args: Parameters<SQL["begin"]>) => {
            await wallet.promise;
            if (mode !== "committed") throw lost();
            return target.begin(...args);
          };
        },
        apply(target, self, args) {
          if (restored) return Reflect.apply(target, self, args);
          failed.resolve();
          return mode === "skipped" ? Promise.resolve([]) : Promise.reject(lost());
        },
      });
      let restored = false;
      const batcher = createSettlementBatcher(db, guard, { retryWindowMs: 0 });
      let acknowledgments = 0;
      const settlement = batcher.submit(item, () => {
        acknowledgments++;
      });
      const forget = () => guard.settlementJournal!.forget([item.requestId]);
      try {
        await failed.promise;
        await forget();
        expect(await recover(Date.now() + 60_000)).toEqual({ recovered: 0, refused: 0 });
        expect(await state()).toEqual({ cash: "1000", held: 300n, charges: [] });
        expect(acknowledgments).toBe(0);
        restored = mode === "retry";
        wallet.resolve();
        const result = await settlement;
        await batcher.drain();
        if (mode === "committed") {
          expect(result.status).toBe("COMMITTED");
        } else if (mode === "retry") {
          expect(result.status).toBe("DEFERRED");
          expect(acknowledgments).toBe(1);
          await forget();
          expect(await recover(Date.now() + 60_000)).toEqual({ recovered: 1, refused: 0 });
        } else {
          expect(result).toMatchObject({ status: "ERROR", chargeId: null, recoveryPending: true });
          expect(acknowledgments).toBe(0);
          expect((await state()).held).toBe(300n);
          expect(await recover(Date.now() + 60_000)).toEqual({ recovered: 1, refused: 0 });
        }
        expect(await recover(Date.now() + 120_000)).toEqual({ recovered: 0, refused: 0 });
        expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
      } finally {
        wallet.resolve();
        await batcher.drain();
        await forget();
        await guard.releaseHold(item.organizationId, item.requestId);
      }
    },
  );

  test.each([0, 1, 2])(
    "property: only accepted pending rows in a mixed final batch can acknowledge after skipping row %i",
    async (skip) => {
      const jobs = await Promise.all(Array.from({ length: 3 }, () => setup()));
      const { infra, guard, recover } = jobs[0]!;
      const rejected = jobs[skip]!.item.requestId;
      const denied = new Proxy(infra.gatewayDb, {
        get(target, key) {
          if (key !== "begin") return Reflect.get(target, key);
          return async () => {
            throw Object.assign(new Error("Connection closed"), {
              code: "ERR_POSTGRES_CONNECTION_CLOSED",
            });
          };
        },
      });
      const batcher = createSettlementBatcher(denied, guard, {
        retryWindowMs: 0,
        lanes: 1,
        highLoadThreshold: 2,
        maxBatchSize: 3,
      });
      const ids = jobs.map(({ item }) => item.requestId);
      const accepted = ids.filter((id) => id !== rejected);
      const signals: string[] = [];
      try {
        expect(await batcher.checkpoint(jobs[skip]!.item)).toBe(true);
        const claimed = await infra.db`UPDATE public.pending_settlements SET state='claimed'
          WHERE request_id=${rejected}::uuid RETURNING request_id`;
        expect(claimed).toHaveLength(1);
        const results = await Promise.all(
          jobs.map(({ item }) => batcher.submit(item, () => signals.push(item.requestId))),
        );
        await batcher.drain();
        expect(signals.sort()).toEqual(accepted.sort());
        expect(results.map((r) => r.status)).toEqual(
          ids.map((id) => (id === rejected ? "ERROR" : "DEFERRED")),
        );
        await guard.settlementJournal!.forget(ids);
        expect(await recover(Date.now() + 60_000)).toEqual({ recovered: 3, refused: 0 });
        for (const { state, charge } of jobs)
          expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
      } finally {
        await batcher.drain();
        await guard.settlementJournal!.forget(ids);
        for (const { item } of jobs) await guard.releaseHold(item.organizationId, item.requestId);
      }
    },
  );

  test.each([1, 3])(
    "property: blocked quota synchronization permits the next %i wallet commits without releasing holds early",
    async (count) => {
      const jobs = await Promise.all(Array.from({ length: count * 2 }, () => setup()));
      const { infra, guard } = jobs[0]!;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let waiting = true;
      let overlapping = false;
      const batcher = createSettlementBatcher(
        infra.gatewayDb,
        {
          ...guard,
          async syncSettleBatch(requests) {
            if (requests.some((request) => request.requestId === jobs.at(-1)!.item.requestId))
              overlapping = waiting;
            entered.resolve();
            await release.promise;
            return guard.syncSettleBatch(requests);
          },
        },
        { lanes: 1, maxBatchSize: count },
      );
      const complete: string[] = [];
      const submit = ({ item }: (typeof jobs)[number]) =>
        batcher.submit(item).then((result) => complete.push(result.status));
      const active = jobs.slice(0, count).map(submit);
      try {
        await entered.promise;
        active.push(...jobs.slice(count).map(submit));
        await waitFor(
          async () => ((await jobs.at(-1)!.state()).charges.length ? true : null),
          1500,
        );
        expect(complete).toEqual([]);
        for (const { state, charge } of jobs)
          expect(await state()).toEqual({ cash: "700", held: 300n, charges: [charge] });
      } finally {
        waiting = false;
        release.resolve();
        await batcher.drain();
        await Promise.all(active);
      }
      expect(overlapping).toBe(false);
      expect(complete).toEqual(jobs.map(() => "COMMITTED"));
      for (const { state, charge } of jobs)
        expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
    },
  );

  test.each([1, 3])(
    "property: %i committed answers can be delivered while both Redis receipts are outstanding",
    async (count) => {
      const jobs = await Promise.all(Array.from({ length: count }, () => setup()));
      const { infra, guard } = jobs[0]!;
      const journal = guard.settlementJournal!;
      const release = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const batcher = createSettlementBatcher(
        infra.gatewayDb,
        {
          ...guard,
          settlementJournal: {
            ...journal,
            async record(items, deadline) {
              await journal.record(items, deadline);
              await release.promise;
            },
          },
          async syncSettleBatch(requests) {
            entered.resolve();
            await release.promise;
            return guard.syncSettleBatch(requests);
          },
        },
        { lanes: 1, maxBatchSize: count },
      );
      const receipts: string[] = [];
      const pending = jobs.map(({ item }) =>
        batcher.submit(item, () => receipts.push(item.requestId)),
      );
      const ids = jobs.map(({ item }) => item.requestId).sort();
      try {
        await entered.promise;
        for (const { state, charge } of jobs) expect((await state()).charges).toEqual([charge]);
        expect([...receipts].sort()).toEqual(ids);
      } finally {
        release.resolve();
        await batcher.drain();
        await Promise.all(pending);
      }
      expect(receipts.sort()).toEqual(ids);
    },
  );

  test.each([1, 3, 8])(
    "property: a late Redis receipt for %i committed charges causes no redundant pending inserts",
    async (count) => {
      const jobs = await Promise.all(Array.from({ length: count }, () => setup()));
      const { infra, guard } = jobs[0]!;
      const journal = guard.settlementJournal!;
      const release = Promise.withResolvers<void>();
      let received = 0;
      let inserts = 0;
      const db = new Proxy(infra.gatewayDb, {
        apply(target, self, args) {
          if (/^\s*INSERT\s+INTO\s+public\.pending_settlements/i.test(args[0][0])) inserts++;
          return Reflect.apply(target, self, args);
        },
      });
      const batcher = createSettlementBatcher(db, {
        ...guard,
        settlementJournal: {
          ...journal,
          async record(items, deadline) {
            await journal.record(items, deadline);
            received += items.length;
            await release.promise;
          },
        },
      });
      try {
        const results = await Promise.all(jobs.map(({ item }) => batcher.submit(item)));
        expect(results.map(({ status }) => status)).toEqual(jobs.map(() => "COMMITTED"));
      } finally {
        release.resolve();
        await batcher.drain();
      }
      expect(received).toBe(count);
      for (const { state, charge } of jobs)
        expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
      expect(inserts).toBe(0);
    },
  );

  test.each([1, 3])(
    "property: %i final answers acknowledged during a blocked wallet commit survive Redis loss",
    async (count) => {
      const jobs = await Promise.all(Array.from({ length: count }, () => setup()));
      const { infra, guard } = jobs[0]!;
      const acknowledged: string[] = [];
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const recorded = Promise.withResolvers<void>();
      const delayed = new Proxy(infra.gatewayDb, {
        get(target, key) {
          if (key !== "begin") return Reflect.get(target, key);
          return async (...args: Parameters<SQL["begin"]>) => {
            entered.resolve();
            await release.promise;
            return target.begin(...args);
          };
        },
      });
      const batcher = createSettlementBatcher(delayed, guard, {
        highLoadThreshold: 2,
        maxBatchSize: 3,
        lanes: 1,
      });
      const submit = () =>
        jobs.map(({ item }) =>
          batcher.submit(item, () => {
            acknowledged.push(item.requestId);
            if (acknowledged.length === count) recorded.resolve();
          }),
        );
      let finals: ReturnType<typeof submit> = [];
      const ids = jobs.map(({ item }) => item.requestId);
      const checkDebits = async () => {
        for (const { state, charge } of jobs)
          expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
      };
      try {
        await infra.db.begin(async (tx) => {
          await tx`LOCK TABLE public.pending_settlements IN SHARE MODE`;
          finals = submit();
          await entered.promise;
          await waitFor(async () => {
            const [blocked] = await tx`SELECT 1 FROM pg_locks
          WHERE relation = 'public.pending_settlements'::regclass AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname=current_database())`;
            return blocked;
          });
          expect(acknowledged).toEqual([]);
        });
        await recorded.promise;
        expect([...acknowledged].sort()).toEqual([...ids].sort());
        await guard.settlementJournal!.forget(ids);
        await recoverPendingSettlements(infra.workerDb, guard, Date.now() + 60_000);
        await checkDebits();
      } finally {
        release.resolve();
        await batcher.drain();
      }
      for (const result of await Promise.all(finals)) expect(result.status).toBe("ALREADY_SETTLED");
      expect(acknowledged).toHaveLength(count);
      await checkDebits();
    },
  );

  test.each([1, 2, 5, 8])(
    "property: %i overlapping polls with Redis offline yield one committed refund",
    async (polls) => {
      const { item, state, infra, guard } = await setup();
      const taskId = await seedFailedVideo(infra.db, item);
      const batcher = createSettlementBatcher(infra.gatewayDb, guard);
      expect((await batcher.submit(item)).status).toBe("COMMITTED");
      await batcher.drain();
      const unavailable = {
        ...guard,
        syncBalance: async () => {
          throw new Error("Redis unavailable");
        },
      };
      const runs = await Promise.allSettled(
        Array.from({ length: polls }, () =>
          reconcileAsyncTaskRefund(infra.workerDb, unavailable, taskId),
        ),
      );
      expect(runs.filter((result) => result.status === "rejected")).toEqual([]);
      expect(
        runs.filter((result) => result.status === "fulfilled" && result.value?.refunded),
      ).toHaveLength(1);
      await runOrphanHoldsSweep(infra.workerDb, guard, { forceReconcile: true });
      expect((await state()).cash).toBe("1000");
      expect(await guard.inspectOrgState(item.organizationId)).toMatchObject({ availAtoms: 1000n });
      const rows =
        await infra.db`SELECT cash_delta_atoms::text AS atoms FROM public.wallet_transactions WHERE reference_id=${item.id!} AND kind='CHARGE_REFUND'`;
      expect([...rows]).toEqual([{ atoms: "300" }]);
    },
  );

  test.each(["answer", "prefix", "final"] as const)(
    "the Redis %s journal stays below 700 bytes and preserves exact billing evidence through replay",
    async (phase) => {
      const { item, state, charge, infra, guard, prefix, recover } = await setup();
      const client = new RedisClient(infra.redisUrl);
      const evidence = {
        rc: "card",
        sc: "supplier",
        customer_metrics: { inputTokens: "1.25", note: 'a\\b,"c"' },
      };
      const saved: SettlementItem = {
        ...item,
        createdAt: new Date().toISOString(),
        channelId: fastUuidV7(),
        channelKeyId: fastUuidV7(),
        pricingSnapshot: evidence,
        supplierCurrency: "USD",
        supplierCostAtoms: 9007199254740993n,
        supplierCostUsdAtoms: 9007199254740993n,
        cacheWrite5mTokens: 13n,
        cacheWrite1hTokens: 17n,
        cacheWrite12hTokens: 11n,
        cacheReadTokens: 0n,
        reasoningTokens: 3n,
        latencyMs: 128,
        ttftMs: 0,
        responseId: "response-one",
      };
      const journal = guard.settlementJournal!;
      const due = Date.now() + 60_000;
      try {
        if (phase === "answer") await journal.record([saved], due);
        else
          expect(
            await journal.writeStreams([{ item: saved, final: phase === "final" }], due),
          ).toEqual([true]);
        const bytes = await client.send("HSTRLEN", [
          prefix + ":settlements:pending",
          item.requestId,
        ]);
        const matching = [];
        for await (const page of journal.scan()) {
          for (const row of page) if (row.item.requestId === item.requestId) matching.push(row);
        }
        expect(matching).toEqual([
          {
            item: saved,
            recoverAfterMs: due,
            ...(phase === "prefix" ? { interrupted: true } : {}),
          },
        ]);
        expect(await recover(due - 1)).toEqual({ recovered: 0, refused: 0 });
        expect(await recover(due)).toEqual({ recovered: 1, refused: 0 });
        expect(await recover(due + 60_000)).toEqual({ recovered: 0, refused: 0 });
        expect(await state()).toEqual({
          cash: "700",
          held: 0n,
          charges: [{ ...charge, supplier_cost_usd_atoms: "9007199254740993" }],
        });
        const replay = await settleChargeBatch(infra.gatewayDb, [item]);
        expect(replay.items).toMatchObject([{ status: "ALREADY_SETTLED", settledTokens: 59n }]);
        expect(bytes).toBeGreaterThan(0);
        expect(bytes).toBeLessThan(700);
      } finally {
        client.close();
        await journal.forget([item.requestId]);
        await guard.releaseHold(item.organizationId, item.requestId);
      }
    },
  );

  test.each([0, 1, 60_000])(
    "property: Redis-only records due after %i ms survive upgrade and settle exactly once",
    async (delay) => {
      const { item, state, charge, infra, guard, prefix, recover } = await setup();
      const redis = new RedisClient(infra.redisUrl);
      const due = Date.now() + delay;
      const usage = { cache_write_tokens: "10", cache_write_12h_tokens: "3" };
      const pending =
        delay === 1
          ? [
              item.requestId,
              item.organizationId,
              item.id,
              null,
              item.apiKeyId,
              item.modelId,
              null,
              null,
              item.operation,
              item.status,
              item.customerCurrency,
              null,
              null,
              null,
              item.spendWindowKey,
              null,
              null,
              { usage },
              "7",
              "11",
              null,
              "10",
              "0",
              null,
              null,
              "300",
              "200",
              "200",
              "50",
              null,
              null,
            ]
          : { ...item, pricingSnapshot: { usage }, cacheWrite5mTokens: 10n };
      const payload = JSON.stringify(
        { item: pending, recoverAfterMs: delay === 0 ? 0 : due },
        (_, v) => (typeof v === "bigint" ? v.toString() : v),
      );
      try {
        await redis.send("HSET", [prefix + ":settlements:pending", item.requestId, payload]);
        if (delay) expect(await recover(due - 1)).toEqual({ recovered: 0, refused: 0 });
        expect(await recover(due)).toEqual({ recovered: 1, refused: 0 });
        expect(await recover(due + 60_000)).toEqual({ recovered: 0, refused: 0 });
        const [row] =
          await infra.db`SELECT cache_write_5m_tokens::text AS standard,cache_write_12h_tokens::text AS extended FROM public.usage_charges WHERE request_id=${item.requestId}`;
        expect(row).toEqual({ standard: "7", extended: "3" });
        expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
      } finally {
        redis.close();
        await guard.settlementJournal!.forget([item.requestId]);
        await guard.releaseHold(item.organizationId, item.requestId);
      }
    },
  );
}
