import { expect, test } from "bun:test";
import { RedisClient, type SQL } from "bun";
import {
  createSettlementBatcher,
  reconcileAsyncTaskRefund,
  refundUsageCharge,
  recoverPendingSettlements,
  type QuotaGuard,
  type SettlementItem,
} from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { runOrphanHoldsSweep } from "../../apps/worker/src/orphan-holds-job.ts";
import type { startIsolatedPgRedis } from "./v6-test-infra.ts";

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

  test("a recorded final answer survives loss of Redis while the wallet commit is blocked", async () => {
    const { item, state, charge, infra, guard } = await setup();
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
    const batcher = createSettlementBatcher(delayed, guard);
    const final = batcher.submit(item, recorded.resolve);
    try {
      await Promise.all([entered.promise, recorded.promise]);
      await guard.settlementJournal!.forget([item.requestId]);
      await recoverPendingSettlements(infra.workerDb, guard, Date.now() + 60_000);
      expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
    } finally {
      release.resolve();
      await batcher.drain();
    }
    expect((await final).status).toBe("ALREADY_SETTLED");
    expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
  });

  test("a committed automatic refund still succeeds when Redis fails and concurrent polls retry", async () => {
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
      Array.from({ length: 5 }, () =>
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
  });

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
        expect(bytes).toBeGreaterThan(0);
        expect(bytes).toBeLessThan(700);
      } finally {
        client.close();
        await journal.forget([item.requestId]);
        await guard.releaseHold(item.organizationId, item.requestId);
      }
    },
  );

  test("a Redis-only answer recorded before the upgrade is still recovered exactly once", async () => {
    const { item, state, charge, infra, guard, prefix, recover } = await setup();
    const redis = new RedisClient(infra.redisUrl);
    const payload = JSON.stringify({ item, recoverAfterMs: 0 }, (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    try {
      await redis.send("HSET", [prefix + ":settlements:pending", item.requestId, payload]);
      const now = Date.now();
      expect(await recover(now)).toEqual({ recovered: 1, refused: 0 });
      expect(await recover(now + 60_000)).toEqual({ recovered: 0, refused: 0 });
      expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
    } finally {
      redis.close();
      await guard.settlementJournal!.forget([item.requestId]);
      await guard.releaseHold(item.organizationId, item.requestId);
    }
  });
}
