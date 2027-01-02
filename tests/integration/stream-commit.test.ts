import { afterAll, beforeAll, expect, test } from "bun:test";
import { RedisClient } from "bun";
import {
  admitWithHydration,
  reconcileQuotaCache,
  createRedisQuotaGuard,
  createSettlementBatcher,
  creditTopup,
  drainUsageDailyRollups,
  hydrateOrgBalance,
  recoverPendingSettlements,
  type QuotaGuard,
  type SettlementItem,
} from "@gateway/billing";
import { createDbPool, fastUuidV7, migrateDatabase } from "@gateway/db";
import { settleWithWalletLocked } from "./settlement-retry-cases.ts";
import { seedBillingOrg, startIsolatedPgRedis } from "./v6-test-infra.ts";

let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>>;
let guard: QuotaGuard;
let redis: RedisClient;
let seq = 0;
const keyPrefix = "stream_commit";
const modelId = fastUuidV7();

beforeAll(async () => {
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-stream-commit-",
    pgUser: "stream_commit_pg",
    dbName: "stg_stream_commit",
  });
  guard = createRedisQuotaGuard(infra.redisUrl, { keyPrefix });
  redis = new RedisClient(infra.redisUrl);
  await infra.db`INSERT INTO public.models (id, public_id, display_name, provider_family) VALUES (${modelId}::uuid,'stream-check','Stream Check','openai')`;
});
afterAll(async () => {
  redis?.close();
  await guard?.close();
  await infra?.stop();
});

async function makeGroup(count: number) {
  const { orgId, keyId } = await seedBillingOrg(infra.db, ++seq, "USD");
  await creditTopup(infra.consoleDb, guard, {
    organizationId: orgId,
    cashAtoms: 1_000_000n,
    idempotencyKey: orgId,
  });
  await guard.syncBalance(await hydrateOrgBalance(infra.db, orgId));
  const items = Array.from({ length: count }, (_, i): SettlementItem => ({
    id: fastUuidV7(),
    requestId: fastUuidV7(),
    createdAt: new Date().toISOString(),
    organizationId: orgId,
    apiKeyId: keyId,
    modelId,
    operation: "chat",
    status: "SETTLED",
    inputTokens: 10n,
    outputTokens: BigInt(i + 1),
    customerCurrency: "USD",
    customerCostAtoms: BigInt(i + 1) * 10n,
    supplierCostUsdAtoms: 0n,
    errorCode: "gateway_interrupted",
  }));
  const reservations = await Promise.all(
    items.map((item) =>
      guard.reserve({ organizationId: orgId, requestId: item.requestId, maxEstAtoms: 3_000n }),
    ),
  );
  expect(reservations.filter((r) => r.status === "OK")).toHaveLength(count);
  return { items, orgId };
}

async function checkpointPrefix(before: bigint, after: bigint) {
  const { items } = await makeGroup(1);
  const item = { ...items[0]!, outputTokens: before, customerCostAtoms: before * 10n };
  const gateway = createSettlementBatcher(infra.gatewayDb, guard);
  expect(await gateway.checkpoint(item)).toBe(true);
  const later = { ...item, outputTokens: after, customerCostAtoms: after * 10n };
  return { item, gateway, later };
}

async function expectPrefix({ requestId, organizationId }: SettlementItem, tokens: bigint) {
  const rows =
    await infra.db`SELECT output_tokens::text AS tokens FROM public.usage_charges WHERE request_id=${requestId}::uuid`;
  expect([...rows]).toEqual([{ tokens: String(tokens) }]);
  const wallet = await hydrateOrgBalance(infra.db, organizationId);
  expect(wallet.cashAtoms).toBe(1_000_000n - tokens * 10n);
  expect((await guard.inspectOrgState(organizationId))?.holdsCount).toBe(0);
}

const prefixes = [1n, 50n, 99n].flatMap((before) =>
  [1n, 50n, 99n].map((after) => ({ before, after })),
);

test.each(prefixes)(
  "a resumed writer cannot overwrite a claimed prefix ($before → $after)",
  async ({ before, after }) => {
    const { item, gateway, later } = await checkpointPrefix(before, after);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const workerDb = new Proxy(infra.workerDb, {
      get: (db, k) =>
        k === "begin"
          ? async (...args: unknown[]) => {
              entered.resolve();
              await resume.promise;
              return Reflect.apply(db.begin, db, args);
            }
          : Reflect.get(db, k),
    });
    const work = recoverPendingSettlements(workerDb, guard, Date.now() + 60_000);
    try {
      await Promise.race([
        entered.promise,
        work.then(() => {
          throw new Error("worker did not start settlement");
        }),
      ]);
      expect(await gateway.checkpoint(later)).toBe(false);
      const lateFinal = await gateway.submit({ ...later, errorCode: null }, undefined, "stream");
      expect(lateFinal).toMatchObject({ status: "ERROR", errorCode: "settlement_claimed" });
    } finally {
      resume.resolve();
      await work;
    }
    expect(await gateway.checkpoint(later)).toBe(false);
    await gateway.drain();
    await expectPrefix(item, before);
  },
);

test.each(prefixes)(
  "a checkpoint cannot replace a final charge left for recovery ($before → $after)",
  async ({ before, after }) => {
    const { item, gateway, later } = await checkpointPrefix(before, after);
    await guard.settlementJournal!.record([{ ...later, errorCode: null }], 0);
    const accepted = await gateway.checkpoint(item);
    await recoverPendingSettlements(infra.workerDb, guard, Date.now() + 60_000);
    expect(accepted).toBe(false);
    await gateway.drain();
    await expectPrefix(item, after);
  },
);

test.each([1, 8, 64, 256])(
  "with %i concurrent streams, each delivered prefix replaces the previous amount and only one debit survives replay",
  async (count) => {
    const { items, orgId } = await makeGroup(count);
    const gateway = createSettlementBatcher(infra.gatewayDb, guard);
    const commandCount = async () => {
      const info = String(await redis.send("INFO", ["commandstats"]));
      return [...info.matchAll(/^cmdstat_(?:evalsha|eval):calls=(\d+)/gm)].reduce(
        (sum, m) => sum + Number(m[1]),
        0,
      );
    };
    const before = await commandCount();
    const expected = new Map<string, bigint>();
    for (const step of [1, 2, 5]) {
      const results = await Promise.all(
        items.map((item, i) => {
          const cost = BigInt(i + 1) * 10n + BigInt(step);
          expected.set(item.requestId, cost);
          return gateway.checkpoint({
            ...item,
            outputTokens: BigInt(i + 1 + step),
            customerCostAtoms: cost,
          });
        }),
      );
      expect(results).toEqual(Array(count).fill(true));
      const latest = new Map<string, bigint>();
      for await (const page of guard.settlementJournal!.scan())
        for (const { item } of page)
          if (item.organizationId === orgId) latest.set(item.requestId, item.customerCostAtoms);
      expect(latest).toEqual(expected);
    }
    const calls = (await commandCount()) - before;
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(calls).toBeLessThanOrEqual(4);
    const now = Date.now() + 60_000;
    await Promise.all([
      recoverPendingSettlements(infra.workerDb, guard, now),
      recoverPendingSettlements(infra.workerDb, guard, now),
    ]);
    expect(await recoverPendingSettlements(infra.workerDb, guard, now)).toEqual({
      recovered: 0,
      refused: 0,
    });
    const rows =
      await infra.db`SELECT request_id, customer_cost_atoms::text AS cost FROM public.usage_charges WHERE organization_id=${orgId}::uuid`;
    expect(rows).toHaveLength(count);
    for (const row of rows) expect(BigInt(row.cost)).toBe(expected.get(row.request_id)!);
    const [wallet] =
      await infra.db`SELECT cash_atoms::text AS cash FROM public.wallets WHERE organization_id=${orgId}::uuid`;
    expect(BigInt(wallet.cash)).toBe(1_000_000n - BigInt(5 * count * (count + 2)));
    expect(await guard.inspectOrgState(orgId)).toMatchObject({
      reservedAtoms: 0n,
      holdsCount: 0,
      inflight: 0,
    });
  },
);

test.each([...prefixes, { before: 1n, after: 77n }])(
  "loss of Redis cannot bypass stream ownership ($before → $after)",
  async ({ before, after }) => {
    const { item, gateway, later } = await checkpointPrefix(before, after);
    await gateway.drain();
    const isolated = createRedisQuotaGuard(infra.redisUrl, { keyPrefix });
    await isolated.close();
    const resumed = createSettlementBatcher(infra.gatewayDb, isolated);
    const late = await resumed.submit({ ...later, errorCode: null }, undefined, "stream");
    await resumed.drain();
    await recoverPendingSettlements(infra.workerDb, guard, Date.now() + 60_000);
    expect(late).toMatchObject({ status: "ERROR", errorCode: "billing_unavailable" });
    await expectPrefix(item, before);
  },
);

test.each(["empty", "stale"] as const)(
  "a crashed gateway and %s Redis must not lose the last acknowledged stream prefix",
  async (loss) => {
    const {
      items: [initial],
      orgId,
    } = await makeGroup(1);
    const gateway = createSettlementBatcher(infra.gatewayDb, guard);
    expect(await gateway.checkpoint(initial!)).toBe(true);
    const key = keyPrefix + ":settlements:pending";
    const old = await redis.send("HGET", [key, initial!.requestId]);
    expect(typeof old).toBe("string");
    const latest = { ...initial!, customerCostAtoms: 370n, outputTokens: 37n };
    expect(await gateway.checkpoint(latest)).toBe(true);
    await gateway.drain();
    await redis.send("FLUSHDB", []);
    if (loss === "stale") await redis.send("HSET", [key, initial!.requestId, String(old)]);
    const worker = createRedisQuotaGuard(infra.redisUrl, { keyPrefix });
    try {
      const due = Date.now() + 60_000;
      await Promise.all(
        Array.from({ length: 3 }, () => recoverPendingSettlements(infra.workerDb, worker, due)),
      );
      const rows =
        await infra.db`SELECT customer_cost_atoms::text AS cost, output_tokens::text AS tokens FROM public.usage_charges WHERE organization_id=${orgId}::uuid`;
      expect([...rows]).toEqual([{ cost: "370", tokens: "37" }]);
      expect((await hydrateOrgBalance(infra.db, orgId)).cashAtoms).toBe(999_630n);
      expect(await recoverPendingSettlements(infra.workerDb, worker, due + 60_000)).toEqual({
        recovered: 0,
        refused: 0,
      });
      expect(await worker.inspectOrgState(orgId)).toMatchObject({
        availAtoms: 999_630n,
        reservedAtoms: 0n,
        holdsCount: 0,
      });
    } finally {
      await worker.close();
    }
  },
);

test.each(["admission", "reconcile"] as const)(
  "after a Redis wipe %s cannot make an acknowledged unsettled prefix spendable again",
  async (path) => {
    const {
      items: [item],
      orgId,
    } = await makeGroup(1);
    const gateway = createSettlementBatcher(infra.gatewayDb, guard);
    expect(await gateway.checkpoint({ ...item!, customerCostAtoms: 1500n })).toBe(true);
    await redis.send("FLUSHDB", []);
    if (path === "reconcile") await reconcileQuotaCache(infra.workerDb, guard);
    const reserve = (maxEstAtoms: bigint) =>
      admitWithHydration(infra.gatewayDb, guard, {
        organizationId: orgId,
        requestId: fastUuidV7(),
        maxEstAtoms,
      });
    try {
      await expect(reserve(998_501n)).rejects.toMatchObject({ code: "QUOTA_UNAVAILABLE" });
    } finally {
      await recoverPendingSettlements(infra.workerDb, guard, Date.now() + 60_000);
    }
    expect(await reserve(998_501n)).toMatchObject({
      status: "REJECT",
      reason: "INSUFFICIENT_BALANCE",
    });
    const allowed = await reserve(998_500n);
    expect(allowed.status).toBe("OK");
    if (allowed.status === "OK") await guard.releaseHold(orgId, allowed.lease.requestId);
  },
);

test.each(["org", "key"] as const)(
  "losing only the %s balance hash must preserve reservations on cold hydration",
  async (part) => {
    const {
      items: [item],
      orgId,
    } = await makeGroup(1);
    const apiKeyId = item!.apiKeyId!;
    const reserve = (maxEstAtoms: bigint) =>
      admitWithHydration(infra.gatewayDb, guard, {
        organizationId: orgId,
        apiKeyId,
        requestId: fastUuidV7(),
        maxEstAtoms,
        spendLimitAtoms: 10_000n,
        spendLimitWindow: "LIFETIME",
      });
    const first = await reserve(7_000n);
    expect(first.status).toBe("OK");
    const key = part === "org" ? "org:" + orgId : "key:" + apiKeyId + ":LIFETIME";
    expect(await redis.send("DEL", [keyPrefix + ":quota:" + key])).toBe(1);
    try {
      if (part === "key") {
        expect(await reserve(3001n)).toMatchObject({
          status: "REJECT",
          reason: "KEY_SPEND_LIMIT_EXCEEDED",
        });
      } else {
        expect(
          await admitWithHydration(infra.gatewayDb, guard, {
            organizationId: orgId,
            requestId: fastUuidV7(),
            maxEstAtoms: 990_001n,
          }),
        ).toMatchObject({ status: "REJECT", reason: "INSUFFICIENT_BALANCE" });
      }
      expect(await guard.inspectOrgState(orgId)).toMatchObject({
        reservedAtoms: 10_000n,
        inflight: 2,
      });
      expect(await guard.inspectKeySpend(apiKeyId, "LIFETIME")).toMatchObject({
        reservedAtoms: 7_000n,
      });
    } finally {
      if (first.status === "OK") await guard.releaseHold(orgId, first.lease.requestId);
      await guard.releaseHold(orgId, item!.requestId);
    }
  },
);

test("loss of only the journal cannot release the dead gateway hold before PostgreSQL recovery", async () => {
  const {
    items: [item],
    orgId,
  } = await makeGroup(1);
  await guard.releaseHold(orgId, item!.requestId);
  expect(
    (
      await guard.reserve({
        organizationId: orgId,
        requestId: item!.requestId,
        maxEstAtoms: 3_000n,
        gwId: "dead-after-prefix",
      })
    ).status,
  ).toBe("OK");
  const gateway = createSettlementBatcher(infra.gatewayDb, guard);
  expect(await gateway.checkpoint(item!)).toBe(true);
  await guard.settlementJournal!.forget([item!.requestId]);
  try {
    await guard.sweepOrphanHolds({ deadGraceMs: 0 });
    expect(await guard.inspectOrgState(orgId)).toMatchObject({
      reservedAtoms: 3_000n,
      holdsCount: 1,
    });
  } finally {
    await recoverPendingSettlements(infra.workerDb, guard, Date.now() + 60_000);
  }
  expect(await guard.inspectOrgState(orgId)).toMatchObject({
    availAtoms: 999_990n,
    reservedAtoms: 0n,
    holdsCount: 0,
  });
});

test("a corrupt Redis organization identity cannot prevent the recovery of an unrelated charge", async () => {
  const {
    items: [valid, other],
    orgId,
  } = await makeGroup(2);
  const invalid = { ...other!, organizationId: "invalid" };
  const journal = guard.settlementJournal!;
  await journal.record([invalid, valid!], 0);
  try {
    expect(await recoverPendingSettlements(infra.workerDb, guard)).toEqual({
      recovered: 1,
      refused: 0,
    });
    expect((await hydrateOrgBalance(infra.db, orgId)).cashAtoms).toBe(999_990n);
    const held = await redis.send("HEXISTS", [
      keyPrefix + ":settlements:unreadable",
      invalid.requestId,
    ]);
    expect(held).toBe(1);
  } finally {
    await journal.forget([invalid.requestId, valid!.requestId]);
    await guard.releaseHold(orgId, other!.requestId);
    await guard.releaseHold(orgId, valid!.requestId);
    await redis.send("HDEL", [keyPrefix + ":settlements:unreadable", invalid.requestId]);
  }
});

test("eight acknowledged prefixes do not write a full journal document and three index entries per frame", async () => {
  const { items, orgId } = await makeGroup(128);
  const batcher = createSettlementBatcher(infra.gatewayDb, guard);
  const [start] = await infra.db`SELECT pg_current_wal_insert_lsn()::text AS lsn`;
  try {
    for (let step = 1; step <= 8; step++) {
      const results = await Promise.all(
        items.map((item) =>
          batcher.checkpoint({
            ...item,
            outputTokens: BigInt(step),
            customerCostAtoms: BigInt(step * 10),
            cacheWrite5mTokens: 0n,
            cacheWrite1hTokens: 0n,
            cacheReadTokens: 0n,
            reasoningTokens: 0n,
            mediaUnits: 0n,
            supplierCostAtoms: BigInt(step * 5),
            supplierCurrency: "USD",
            supplierCostUsdAtoms: BigInt(step * 5),
            latencyMs: step * 25,
            ttftMs: 20,
            pricingSnapshot: { rc: "customer", sc: "supplier", tier: 2 },
          }),
        ),
      );
      expect(results).toEqual(Array(128).fill(true));
    }
    const [wal] =
      await infra.db`SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),${start.lsn}::pg_lsn)::int AS bytes`;
    expect(wal.bytes / 128).toBeLessThan(7000);
  } finally {
    await batcher.drain();
    await guard.settlementJournal!.forget(items.map((item) => item.requestId));
    await recoverPendingSettlements(infra.workerDb, guard, Date.now() + 60_000);
  }
  const [charges] =
    await infra.db`SELECT count(*)::int AS n FROM public.usage_charges WHERE organization_id=${orgId}::uuid AND customer_cost_atoms=80 AND output_tokens=8 AND supplier_cost_usd_atoms=40`;
  expect(charges.n).toBe(128);
});

test("0020 checkpoints keep their owner, exact quantities and price evidence through migration and replay", async () => {
  await infra.db.unsafe("CREATE DATABASE settlement_history");
  const db = createDbPool(
    new URL("/settlement_history", infra.databaseUrl).toString(),
    "migration",
  );
  try {
    expect(await migrateDatabase(db, 2026122705)).toBe(2026122705);
    const { orgId, keyId } = await seedBillingOrg(db, 1, "USD");
    const requestId = fastUuidV7(),
      id = fastUuidV7(),
      channelId = fastUuidV7(),
      channelKeyId = fastUuidV7();
    const createdAt = new Date().toISOString();
    const pricingSnapshot = {
      rc: "card",
      tier: 2,
      reported_usage: { input_tokens: "9007199254740993" },
      customer_metrics: { value: 'a\\b,"c"' },
    };
    const item = {
      id,
      requestId,
      createdAt,
      organizationId: orgId,
      apiKeyId: keyId,
      channelId,
      channelKeyId,
      modelId,
      operation: "chat",
      status: "SETTLED",
      customerCurrency: "USD",
      supplierCurrency: "USD",
      fxRateSnapshot: "1.000000",
      spendWindowKey: "LIFETIME",
      responseId: "resp_123",
      ttftMs: 13,
      latencyMs: 121,
      pricingSnapshot,
      inputTokens: "51",
      outputTokens: "37",
      cacheReadTokens: "7",
      cacheWrite5mTokens: "3",
      cacheWrite1hTokens: "4",
      reasoningTokens: "11",
      mediaUnits: "2",
      customerCostAtoms: "370",
      supplierCostAtoms: "9007199254740993",
      supplierCostUsdAtoms: "9007199254740993",
      subsidyAtoms: "15",
      errorCode: "gateway_interrupted",
    };
    const payload = JSON.stringify({ item, recoverAfterMs: 0, interrupted: true });
    await db`INSERT INTO public.pending_settlements(request_id,organization_id,state,payload,recover_after_ms)
      VALUES(${requestId}::uuid,${orgId}::uuid,'stream',${payload},0)`;
    await migrateDatabase(db);
    await migrateDatabase(db);
    await creditTopup(db, null, { organizationId: orgId, cashAtoms: 1000n, idempotencyKey: orgId });
    const balance = await hydrateOrgBalance(db, orgId);
    expect(balance.hasPendingCharges).toBe(true);
    expect(await recoverPendingSettlements(db, guard)).toEqual({ recovered: 1, refused: 0 });
    expect(await recoverPendingSettlements(db, guard, Date.now() + 60000)).toEqual({
      recovered: 0,
      refused: 0,
    });
    expect((await hydrateOrgBalance(db, orgId)).cashAtoms).toBe(630n);
    const rows = await db`
      SELECT c.id,c.organization_id,c.api_key_id,c.channel_id,c.channel_key_id,c.model_id,
        c.operation,c.status,c.customer_currency,c.supplier_currency,c.fx_rate_snapshot::text,c.spend_window_key,
        c.response_id,c.ttft_ms,c.latency_ms,p.snapshot,c.input_tokens::text,c.output_tokens::text,
        c.cache_read_tokens::text,c.cache_write_5m_tokens::text,c.cache_write_1h_tokens::text,c.reasoning_tokens::text,
        c.media_units::text,c.customer_cost_atoms::text,c.supplier_cost_atoms::text,c.supplier_cost_usd_atoms::text,
        c.subsidy_atoms::text,c.error_code
      FROM public.usage_charges c JOIN public.pricing_snapshots p ON p.id=c.pricing_snapshot_id
      WHERE c.request_id=${requestId}::uuid AND c.created_at=${createdAt}::timestamptz
    `;
    expect([...rows]).toEqual([
      {
        id,
        organization_id: orgId,
        api_key_id: keyId,
        channel_id: channelId,
        channel_key_id: channelKeyId,
        model_id: modelId,
        operation: "chat",
        status: "SETTLED",
        customer_currency: "USD",
        supplier_currency: "USD",
        fx_rate_snapshot: "1.000000",
        spend_window_key: "LIFETIME",
        response_id: "resp_123",
        ttft_ms: 13,
        latency_ms: 121,
        snapshot: pricingSnapshot,
        input_tokens: "51",
        output_tokens: "37",
        cache_read_tokens: "7",
        cache_write_5m_tokens: "3",
        cache_write_1h_tokens: "4",
        reasoning_tokens: "11",
        media_units: "2",
        customer_cost_atoms: "370",
        supplier_cost_atoms: "9007199254740993",
        supplier_cost_usd_atoms: "9007199254740993",
        subsidy_atoms: "15",
        error_code: "gateway_interrupted",
      },
    ]);
  } finally {
    await db.close({ timeout: 2 });
    await infra.db.unsafe("DROP DATABASE settlement_history");
  }
});

test.each(["checkpoint", "final"] as const)(
  "losing the Redis journal cannot transfer a live PostgreSQL stream to another charge ID through a rejected %s",
  async (phase) => {
    const {
      items: [original],
      orgId,
    } = await makeGroup(1);
    const gateway = createSettlementBatcher(infra.gatewayDb, guard);
    expect(await gateway.checkpoint(original!)).toBe(true);
    await guard.settlementJournal!.forget([original!.requestId]);
    const intruder = { ...original!, id: fastUuidV7(), customerCostAtoms: 999n };
    if (phase === "checkpoint") expect(await gateway.checkpoint(intruder)).toBe(false);
    else
      expect(
        await gateway.submit({ ...intruder, errorCode: null }, undefined, "stream"),
      ).toMatchObject({ status: "ERROR", errorCode: "settlement_claimed" });
    await gateway.drain();
    await recoverPendingSettlements(infra.workerDb, guard, Date.now() + 60000);
    const rows =
      await infra.db`SELECT id,customer_cost_atoms::text AS cost FROM public.usage_charges WHERE organization_id=${orgId}::uuid`;
    expect([...rows]).toEqual([{ id: original!.id, cost: "10" }]);
  },
);

test("mixed checkpoints with and without a charge ID preserve ownership and allocate only one missing ID on recovery", async () => {
  const {
    items: [a, b],
    orgId,
  } = await makeGroup(2);
  const implicit = { ...a!, id: undefined };
  const batcher = createSettlementBatcher(infra.gatewayDb, guard);
  for (const amount of [10n, 30n]) {
    expect(
      await Promise.all([
        batcher.checkpoint({ ...implicit, customerCostAtoms: amount }),
        batcher.checkpoint(b!),
      ]),
    ).toEqual([true, true]);
  }
  await batcher.drain();
  await guard.settlementJournal!.forget([a!.requestId, b!.requestId]);
  const now = Date.now() + 60000;
  expect(await recoverPendingSettlements(infra.workerDb, guard, now)).toEqual({
    recovered: 2,
    refused: 0,
  });
  expect(await recoverPendingSettlements(infra.workerDb, guard, now + 60000)).toEqual({
    recovered: 0,
    refused: 0,
  });
  const rows =
    await infra.db`SELECT id,request_id,customer_cost_atoms::text AS cost FROM public.usage_charges WHERE organization_id=${orgId}::uuid ORDER BY customer_cost_atoms DESC`;
  expect([...rows]).toEqual([
    { id: expect.any(String), request_id: a!.requestId, cost: "30" },
    { id: b!.id, request_id: b!.requestId, cost: "20" },
  ]);
  expect(rows[0].id).not.toBe(b!.id);
  expect((await hydrateOrgBalance(infra.db, orgId)).cashAtoms).toBe(999950n);
});

test.each([1, 3, 8])(
  "replaying %i payments between Redis and PostgreSQL cleanup cannot debit twice",
  async (count) => {
    const { items, orgId } = await makeGroup(count);
    const journal = guard.settlementJournal!;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const paused = {
      ...guard,
      settlementJournal: {
        ...journal,
        async forget(ids: readonly string[]) {
          await journal.forget(ids);
          entered.resolve();
          await resume.promise;
        },
      },
    };
    const gateway = createSettlementBatcher(infra.gatewayDb, paused, { maxBatchSize: count });
    let draining: Promise<void> | undefined;
    try {
      const payments = await settleWithWalletLocked(infra.db, gateway, orgId, items);
      draining = gateway.drain();
      expect(payments.map((payment) => payment.status)).toEqual(Array(count).fill("COMMITTED"));
      await Promise.race([
        entered.promise,
        draining.then(() => {
          throw new Error("Shutdown returned before cleanup");
        }),
      ]);
      expect(await recoverPendingSettlements(infra.workerDb, guard, Date.now() + 60_000)).toEqual({
        recovered: count,
        refused: 0,
      });
    } finally {
      resume.resolve();
      await (draining ?? gateway.drain());
    }
    const [row] = await infra.db`
    SELECT count(*)::int AS charges, count(DISTINCT request_id)::int AS requests,
      sum(customer_cost_atoms)::text AS total FROM public.usage_charges WHERE organization_id=${orgId}::uuid
  `;
    const total = BigInt(5 * count * (count + 1));
    expect(row).toMatchObject({ charges: count, requests: count, total: String(total) });
    expect((await hydrateOrgBalance(infra.db, orgId)).cashAtoms).toBe(1_000_000n - total);
    expect(await guard.inspectOrgState(orgId)).toMatchObject({
      availAtoms: 1_000_000n - total,
      reservedAtoms: 0n,
      holdsCount: 0,
    });
    expect(await recoverPendingSettlements(infra.workerDb, guard, Date.now() + 120_000)).toEqual({
      recovered: 0,
      refused: 0,
    });
  },
);

test("0021 cannot move a mismatched 0020 payload to a different request or wallet", async () => {
  await infra.db.unsafe("CREATE DATABASE settlement_conflict");
  const db = createDbPool(
    new URL("/settlement_conflict", infra.databaseUrl).toString(),
    "migration",
  );
  try {
    await migrateDatabase(db, 2026122705);
    const requestId = fastUuidV7(),
      organizationId = fastUuidV7();
    for (const field of ["organizationId", "requestId"]) {
      const item = { requestId, organizationId, customerCostAtoms: "999", [field]: fastUuidV7() };
      const payload = JSON.stringify({ item, recoverAfterMs: 0 });
      await db`INSERT INTO public.pending_settlements(request_id,organization_id,state,payload,recover_after_ms)
        VALUES(${requestId}::uuid,${organizationId}::uuid,'final',${payload},0)`;
      await expect(migrateDatabase(db)).rejects.toThrow("Pending settlement identity mismatch");
      const rows = await db`DELETE FROM public.pending_settlements RETURNING payload`;
      expect([...rows]).toEqual([{ payload }]);
    }
    await migrateDatabase(db);
  } finally {
    await db.close({ timeout: 2 });
    await infra.db.unsafe("DROP DATABASE settlement_conflict");
  }
});

test("recovering a backlog does not scan every due charge again for each page", async () => {
  const {
    items: [item],
    orgId,
  } = await makeGroup(1);
  const gateway = createSettlementBatcher(infra.gatewayDb, guard);
  expect(await gateway.checkpoint(item!)).toBe(true);
  await gateway.drain();
  await guard.settlementJournal!.forget([item!.requestId]);
  const count = 4096;
  await infra.db`INSERT INTO public.pending_settlements(request_id,organization_id,charge_id,state,payload,recover_after_ms)
    SELECT gen_random_uuid(),organization_id,gen_random_uuid()::text,state,payload,recover_after_ms
    FROM public.pending_settlements CROSS JOIN generate_series(2,${count}::int) WHERE request_id=${item!.requestId}::uuid`;
  await infra.db`ANALYZE public.pending_settlements`;
  await infra.db`SELECT pg_stat_reset_single_table_counters('public.pending_settlements'::regclass)`;
  const db = createDbPool(infra.workerUrl, "worker", { max: 1 });
  try {
    expect(await recoverPendingSettlements(db, guard, Date.now() + 60000)).toEqual({
      recovered: count,
      refused: 0,
    });
    await db`SELECT pg_stat_force_next_flush()`;
  } finally {
    await db.close({ timeout: 2 });
  }
  const [cost] =
    await infra.db`SELECT (seq_tup_read+idx_tup_fetch)::int AS visits FROM pg_stat_user_tables WHERE relname='pending_settlements'`;
  expect(cost.visits).toBeGreaterThanOrEqual(count);
  expect(cost.visits).toBeLessThan(count * 6);
  expect((await hydrateOrgBalance(infra.db, orgId)).cashAtoms).toBe(959040n);
});

test("property: migration splits only verified 12h writes and never replays the rolled prefix", async () => {
  await infra.db.unsafe("CREATE DATABASE ttl_history");
  const db = createDbPool(new URL("/ttl_history", infra.databaseUrl).toString(), "migration");
  try {
    await migrateDatabase(db, 2026123101);
    const { orgId } = await seedBillingOrg(db, 1, "USD");
    const day = new Date().toISOString().slice(0, 10);
    const cases = [
      [10, 3, 3],
      [6, 6, 6],
      [7, 8, 0],
      [4, 0, 0],
      [9, 2, 0],
    ] as const;
    const ids = [];
    for (const [w, l] of cases) {
      const usage = {
        cache_write_tokens: String(w === 9 ? 8 : w),
        cache_write_12h_tokens: String(l),
      };
      const snapshot = { usage, reported_usage: { ...usage, cache_write_12h_tokens: "1" } };
      const id = fastUuidV7();
      ids.push(id);
      const [row] =
        await db`INSERT INTO public.pricing_snapshots(digest,snapshot) VALUES (uuid_send(${id}::uuid),${db.json(snapshot)}) RETURNING id`;
      await db`INSERT INTO public.usage_charges (id,request_id,organization_id,model_id,operation,status,customer_currency,customer_cost_atoms,cash_deducted_atoms,cache_write_5m_tokens,pricing_snapshot_id,pricing_snapshot,created_at)
        VALUES (${id},${fastUuidV7()},${orgId},${modelId},'chat','SETTLED','USD',29,29,${w},${w === 6 ? null : row.id},${w === 6 ? db.json(snapshot) : null},${day}::date::timestamp AT TIME ZONE 'UTC')`;
    }
    await db`INSERT INTO public.usage_daily_rollups(day,organization_id,api_key_id,model_id,channel_id,customer_currency,request_count,customer_cost_atoms)
      VALUES (${day},${orgId},'00000000-0000-0000-0000-000000000000',${modelId},'00000000-0000-0000-0000-000000000000','USD',1,29)`;
    await db`UPDATE public.platform_settings SET value=(SELECT jsonb_build_object('last_commit_xid',commit_xid::text,'last_id',id::text) FROM public.usage_charges WHERE id=${ids[0]!}) WHERE key='usage_rollup_watermark'`;
    const pendingId = fastUuidV7();
    const payload = Array<unknown>(28).fill(null);
    payload[14] = { usage: { cache_write_tokens: "10", cache_write_12h_tokens: "3" } };
    payload[18] = "10";
    payload[22] = "29";
    await db`INSERT INTO public.pending_settlements (request_id,organization_id,state,payload,recover_after_ms) VALUES (${pendingId},${orgId},'refused',${JSON.stringify(payload)},0)`;
    await migrateDatabase(db);
    const [upgraded] =
      await db`SELECT state,payload::json->>18 AS standard,payload::json->>28 AS extended,payload::json->>22 AS cost FROM public.pending_settlements WHERE request_id=${pendingId}`;
    expect(upgraded).toEqual({ state: "refused", standard: "7", extended: "3", cost: "29" });
    const totals = async () =>
      (
        await db`SELECT cache_write_5m_tokens::text AS standard,cache_write_12h_tokens::text AS extended,customer_cost_atoms::text AS cost FROM public.usage_daily_rollups`
      )[0];
    expect(await totals()).toEqual({ standard: "7", extended: "3", cost: "29" });
    await drainUsageDailyRollups(db, 1);
    await drainUsageDailyRollups(db);
    expect(await totals()).toEqual({ standard: "27", extended: "9", cost: "145" });
    for (const [index, [w, , l]] of cases.entries()) {
      const [charge] =
        await db`SELECT cache_write_5m_tokens::text AS standard,cache_write_12h_tokens::text AS extended,customer_cost_atoms::text AS cost FROM public.usage_charges WHERE id=${ids[index]!}`;
      expect(charge).toEqual({ standard: String(w - l), extended: String(l), cost: "29" });
    }
  } finally {
    await db.close({ timeout: 2 });
    await infra.db.unsafe("DROP DATABASE ttl_history");
  }
});
