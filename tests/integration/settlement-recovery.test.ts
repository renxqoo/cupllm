import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  auditBillingConservation,
  createMemoryQuotaGuard,
  createRedisQuotaGuard,
  createSettlementBatcher,
  creditTopup,
  hydrateOrgBalance,
  recoverPendingSettlements,
  settleChargeBatch,
  type QuotaGuard,
  type SettlementItem,
  type SubsidyBudgetRequest,
} from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { RedisClient, type SQL } from "bun";
import { createRequestLogSpool } from "../../apps/gateway/src/request-log-spool.ts";
import { createGatewayMetrics } from "../../apps/gateway/src/metrics.ts";
import {
  createRequestLogWriter,
  type InferenceRequestLogEntry,
} from "../../apps/gateway/src/request-log-writer.ts";
import { registerSettlementRetryCases } from "./settlement-retry-cases.ts";
import { runOrphanHoldsSweep } from "../../apps/worker/src/orphan-holds-job.ts";
import { seedBillingOrg, startIsolatedPgRedis, waitFor } from "./v6-test-infra.ts";

const PREFIX = "stg_recovery";
const LEASE_OVER_MS = 60_000;
const HOUR_MS = 3_600_000;
const modelId = fastUuidV7();
let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>>;
let guard: QuotaGuard;
let organizations = 0;

const openGuard = () => createRedisQuotaGuard(infra.redisUrl, { keyPrefix: PREFIX });

beforeAll(async () => {
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-settlement-recovery-",
    pgUser: "settlement_recovery_pg",
    dbName: "stg_settlement_recovery",
  });
  guard = openGuard();
  await infra.db`INSERT INTO public.models (id, public_id, display_name, provider_family) VALUES (${modelId}::uuid, 'recovery-model', 'Recovery Model', 'openai')`;
});

afterAll(async () => {
  await guard?.close();
  await infra?.stop();
});

const unreachable = (): SQL =>
  new Proxy(infra.gatewayDb, {
    get(target, key) {
      if (key !== "begin") return Reflect.get(target, key);
      return async () => {
        throw Object.assign(new Error("Connection closed"), {
          code: "ERR_POSTGRES_CONNECTION_CLOSED",
        });
      };
    },
  });

async function setup() {
  organizations += 1;
  const { orgId, keyId } = await seedBillingOrg(infra.db, organizations, "USD");
  const item: SettlementItem = {
    id: fastUuidV7(),
    requestId: fastUuidV7(),
    organizationId: orgId,
    apiKeyId: keyId,
    spendWindowKey: "LIFETIME",
    modelId,
    operation: "chat",
    status: "SETTLED",
    inputTokens: 7n,
    outputTokens: 11n,
    customerCurrency: "USD",
    customerCostAtoms: 300n,
    supplierCostAtoms: 200n,
    supplierCostUsdAtoms: 200n,
    subsidyAtoms: 50n,
  };
  await creditTopup(infra.consoleDb, guard, {
    organizationId: orgId,
    cashAtoms: 1_000n,
    idempotencyKey: `topup-${orgId}`,
  });
  await guard.syncBalance(await hydrateOrgBalance(infra.db, orgId));
  const lease = await guard.reserve({
    organizationId: orgId,
    requestId: item.requestId,
    maxEstAtoms: 500n,
  });
  expect(lease.status).toBe("OK");
  const state = async () => {
    const [wallet] = await infra.db<{ cash: string }[]>`
      SELECT cash_atoms::text AS cash FROM public.wallets WHERE organization_id = ${orgId}::uuid
    `;
    const charges = await infra.db`
      SELECT id, input_tokens::text, output_tokens::text, customer_cost_atoms::text,
        supplier_cost_usd_atoms::text, subsidy_atoms::text, spend_window_key
      FROM public.usage_charges WHERE request_id = ${item.requestId}::uuid
    `;
    const held = (await guard.inspectOrgState(orgId))?.reservedAtoms;
    return { cash: wallet!.cash, held, charges: charges.map((row: object) => ({ ...row })) };
  };
  const charge = {
    id: item.id,
    input_tokens: "7",
    output_tokens: "11",
    customer_cost_atoms: "300",
    supplier_cost_usd_atoms: "200",
    subsidy_atoms: "50",
    spend_window_key: "LIFETIME",
  };
  return { item, state, charge };
}

async function pendingRequests(): Promise<string[]> {
  const ids: string[] = [];
  for await (const entries of guard.settlementJournal!.scan())
    ids.push(...entries.map(({ item }) => item.requestId));
  return ids;
}

const recover = (nowMs: number) => recoverPendingSettlements(infra.workerDb, guard, nowMs);

test("symptom: killing the gateway during a database outage lost the charge of a delivered answer", async () => {
  const { item, state, charge } = await setup();
  const gateway = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
        import { createRedisQuotaGuard, createSettlementBatcher } from "@gateway/billing";
        import { createDbPool } from "@gateway/db";
        const input = JSON.parse(process.env.ITEM);
        for (const key of ["inputTokens", "outputTokens", "customerCostAtoms", "supplierCostAtoms", "supplierCostUsdAtoms", "subsidyAtoms"])
          input[key] = BigInt(input[key]);
        const db = createDbPool("postgres://nobody@127.0.0.1:1/none", "gateway", { max: 1 });
        const guard = createRedisQuotaGuard(process.env.REDIS, { keyPrefix: "${PREFIX}" });
        void createSettlementBatcher(db, guard).submit(input);
        setInterval(() => undefined, 1_000);
      `,
    ],
    {
      cwd: `${import.meta.dir}/../../apps/gateway`,
      env: {
        PATH: process.env.PATH,
        REDIS: infra.redisUrl,
        ITEM: JSON.stringify(item, (_key, value) =>
          typeof value === "bigint" ? value.toString() : value,
        ),
      },
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  let log = "";
  for await (const chunk of gateway.stderr) {
    log += new TextDecoder().decode(chunk);
    if (log.includes("settlement_retry")) break;
  }
  gateway.kill("SIGKILL");
  await gateway.exited;
  expect(log).toContain("settlement_retry");
  expect(await state()).toEqual({ cash: "1000", held: 300n, charges: [] });

  expect(await recover(Date.now())).toEqual({ recovered: 0, refused: 0 });
  expect(await recover(Date.now() + LEASE_OVER_MS)).toEqual({ recovered: 1, refused: 0 });
  expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
  expect(await pendingRequests()).toEqual([]);
  expect(await recover(Date.now() + LEASE_OVER_MS)).toEqual({ recovered: 0, refused: 0 });
  expect((await auditBillingConservation(infra.db, guard)).ok).toBe(true);
});

test("symptom: a commit that hangs left the charge only in gateway memory", async () => {
  const { item, state, charge } = await setup();
  const hanging = new Proxy(infra.gatewayDb, {
    get: (target, key) =>
      key === "begin" ? () => new Promise(() => undefined) : Reflect.get(target, key),
  });
  void createSettlementBatcher(hanging, guard).submit(item);
  await waitFor(async () => ((await pendingRequests()).length === 1 ? true : null), 2_000);
  await recover(Date.now() + LEASE_OVER_MS);
  expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
});

test("a gateway that shuts down during an outage hands its charges to the worker", async () => {
  const { item, state, charge } = await setup();
  const batcher = createSettlementBatcher(unreachable(), guard, { drainRetryMs: 50 });
  const settlement = batcher.submit(item);
  await batcher.drain();
  expect(await settlement).toMatchObject({ status: "DEFERRED", chargeId: item.id });
  expect(await pendingRequests()).toEqual([item.requestId]);
  await recover(Date.now() + LEASE_OVER_MS);
  expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
});

test("a charge settled by both the worker and its gateway is paid once", async () => {
  const { item, state, charge } = await setup();
  let down = true;
  const offline = unreachable();
  const db = new Proxy(infra.gatewayDb, {
    get: (target, key) => Reflect.get(down ? offline : target, key),
  });
  const batcher = createSettlementBatcher(db, guard);
  const settlement = batcher.submit(item);
  await waitFor(async () => ((await pendingRequests()).length === 1 ? true : null), 5_000);
  expect(await recover(Date.now() + LEASE_OVER_MS)).toEqual({ recovered: 1, refused: 0 });
  down = false;
  expect(await settlement).toMatchObject({ status: "ALREADY_SETTLED", chargeId: item.id });
  await batcher.drain();
  expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
  expect(await pendingRequests()).toEqual([]);
});

test("a committed charge leaves nothing for the worker to settle", async () => {
  const { item } = await setup();
  const batcher = createSettlementBatcher(infra.gatewayDb, guard);
  expect(await batcher.submit(item)).toMatchObject({ status: "COMMITTED" });
  await batcher.drain();
  expect(await pendingRequests()).toEqual([]);
});

test.each([false, true])(
  "a refused charge stays pending independently of batch order (first=%s)",
  async (first) => {
    const good = await setup();
    const bad = await setup();
    const now = Date.now();
    const rejected = { ...bad.item, customerCurrency: "POINTS" as const };
    await guard.settlementJournal!.record(
      first ? [rejected, good.item] : [good.item, rejected],
      now,
    );
    expect(await runOrphanHoldsSweep(infra.workerDb, guard)).toMatchObject({
      settlementsRecovered: 1,
      settlementsRefused: 1,
    });
    expect((await good.state()).cash).toBe("700");
    expect((await bad.state()).charges).toEqual([]);
    expect(await pendingRequests()).toEqual([bad.item.requestId]);
    expect(await recover(now + HOUR_MS - 60_000)).toEqual({ recovered: 0, refused: 0 });
    await guard.settlementJournal!.record([bad.item], now);
    expect(await recover(now)).toEqual({ recovered: 1, refused: 0 });
    expect((await bad.state()).cash).toBe("700");
  },
);

test.each(["{not json", "null", "[]", "false"])(
  "an unreadable journal entry (%s) must not block other payments or the hold sweep",
  async (invalid) => {
    const { item, state, charge } = await setup();
    const redis = new RedisClient(infra.redisUrl);
    const [garbled, incomplete] = [fastUuidV7(), fastUuidV7()];
    const partial = JSON.stringify({ item: { requestId: incomplete }, recoverAfterMs: 0 });
    try {
      await redis.send("HSET", [
        `${PREFIX}:settlements:pending`,
        garbled,
        invalid,
        incomplete,
        partial,
      ]);
      await guard.settlementJournal!.record([item], Date.now());
      expect(await runOrphanHoldsSweep(infra.workerDb, guard)).toMatchObject({
        settlementsRecovered: 1,
        settlementsRefused: 0,
      });
      expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
      expect(await redis.send("HKEYS", [`${PREFIX}:settlements:pending`])).toEqual([]);
      const kept = (await redis.send("HGETALL", [`${PREFIX}:settlements:unreadable`])) as object;
      expect({ ...kept }).toEqual({ [garbled]: invalid, [incomplete]: partial });
    } finally {
      await redis.send("HDEL", [`${PREFIX}:settlements:unreadable`, garbled, incomplete]);
      redis.close();
    }
  },
);

test("symptom: expired holds stayed reserved while pending charges could not be read", async () => {
  const { item, state } = await setup();
  await guard.releaseHold(item.organizationId, item.requestId);
  await guard.reserve({
    organizationId: item.organizationId,
    requestId: fastUuidV7(),
    maxEstAtoms: 400n,
    ttlMs: 1_000,
  });
  expect((await state()).held).toBe(400n);
  const broken = new Proxy(guard, {
    get: (target, key) =>
      key === "settlementJournal"
        ? {
            ...target.settlementJournal,
            scan: () => {
              throw new Error("scan failed");
            },
          }
        : Reflect.get(target, key),
  });
  await waitFor(async () => {
    await runOrphanHoldsSweep(infra.workerDb, broken);
    return (await state()).held === 0n ? true : null;
  }, 10_000);
});

test("symptom: an answer whose charge the database refused was never billed", async () => {
  const { item, state, charge } = await setup();
  await infra.db`ALTER TABLE public.usage_charges ADD CONSTRAINT refuse_slow CHECK (latency_ms <> 4242)`;
  const batcher = createSettlementBatcher(infra.gatewayDb, guard);
  expect(await batcher.submit({ ...item, latencyMs: 4_242 })).toMatchObject({
    status: "DEFERRED",
    chargeId: item.id,
    errorCode: "23514",
  });
  await batcher.drain();
  expect(await pendingRequests()).toEqual([item.requestId]);
  expect(await state()).toEqual({ cash: "1000", held: 300n, charges: [] });
  await guard.sweepOrphanHolds({ deadGraceMs: 0 });
  expect((await state()).held).toBe(300n);

  expect(await recover(Date.now() + LEASE_OVER_MS)).toEqual({ recovered: 0, refused: 0 });
  expect(await recover(Date.now() + HOUR_MS)).toEqual({ recovered: 0, refused: 1 });
  expect((await state()).held).toBe(300n);
  await infra.db`ALTER TABLE public.usage_charges DROP CONSTRAINT refuse_slow`;
  expect(await recover(Date.now() + 2 * HOUR_MS)).toEqual({ recovered: 1, refused: 0 });
  expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
  expect(await pendingRequests()).toEqual([]);
});

test.each([1n, 300n, 500n, 999n])(
  "property: a pending debt of %s leaves only its exact complement available",
  async (debt) => {
    const { item, state } = await setup();
    await guard.keepHold({
      organizationId: item.organizationId,
      requestId: item.requestId,
      holdAtoms: debt,
      actualTokens: 18n,
      ttlMs: 60_000,
    });
    expect((await state()).held).toBe(debt);
    const other = fastUuidV7();
    try {
      const reserve = (maxEstAtoms: bigint) =>
        guard.reserve({ organizationId: item.organizationId, requestId: other, maxEstAtoms });
      expect(await reserve(1001n - debt)).toMatchObject({
        status: "REJECT",
        reason: "INSUFFICIENT_BALANCE",
      });
      expect((await reserve(1000n - debt)).status).toBe("OK");
      expect((await state()).held).toBe(1000n);
    } finally {
      await guard.releaseHold(item.organizationId, other);
      await guard.releaseHold(item.organizationId, item.requestId);
    }
  },
);

test("symptom: a gateway killed while streaming never billed what it had sent", async () => {
  const { item, state, charge } = await setup();
  await guard.releaseHold(item.organizationId, item.requestId);
  await guard.reserve({
    organizationId: item.organizationId,
    requestId: item.requestId,
    maxEstAtoms: 500n,
    gwId: "gw-killed",
  });
  const batcher = createSettlementBatcher(infra.gatewayDb, guard);
  const partial = { ...item, createdAt: new Date().toISOString() };
  expect(await batcher.checkpoint({ ...partial, customerCostAtoms: 100n })).toBe(true);
  expect(await batcher.checkpoint(partial)).toBe(true);
  await guard.sweepOrphanHolds({ deadGraceMs: 0 });
  expect(await state()).toEqual({ cash: "1000", held: 500n, charges: [] });
  expect(await recover(Date.now())).toEqual({ recovered: 0, refused: 0 });
  expect(await recover(Date.now() + LEASE_OVER_MS)).toEqual({ recovered: 1, refused: 0 });
  expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
});

test("the final charge replaces its checkpoints", async () => {
  const { item, state, charge } = await setup();
  const batcher = createSettlementBatcher(infra.gatewayDb, guard);
  const createdAt = new Date().toISOString();
  void batcher.checkpoint({ ...item, createdAt, customerCostAtoms: 100n });
  expect(await batcher.submit({ ...item, createdAt })).toMatchObject({ status: "COMMITTED" });
  await batcher.drain();
  expect(await pendingRequests()).toEqual([]);
  expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
});

test("a stream needs a PostgreSQL checkpoint and a live Redis hold before releasing another prefix", async () => {
  const { item, state, charge } = await setup();
  const noRedis = new Proxy(guard, {
    get: (target, key) =>
      key === "settlementJournal"
        ? { writeStreams: () => Promise.reject(new Error("connect ECONNREFUSED")) }
        : Reflect.get(target, key),
  });
  const noDatabase = new Proxy(infra.gatewayDb, {
    apply: () => Promise.reject(new Error("connect ECONNREFUSED")),
  });
  expect(await createSettlementBatcher(infra.gatewayDb, guard).checkpoint(item)).toBe(true);
  const next = { ...item, customerCostAtoms: 400n, outputTokens: 17n };
  expect(await createSettlementBatcher(noDatabase, guard).checkpoint(next)).toBe(false);
  expect(await createSettlementBatcher(infra.gatewayDb, noRedis).checkpoint(item)).toBe(false);
  expect(await createSettlementBatcher(noDatabase, noRedis).checkpoint(item)).toBe(false);
  expect(await recover(Date.now() + LEASE_OVER_MS)).toEqual({ recovered: 1, refused: 0 });
  expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
});

registerSettlementRetryCases(async () => ({
  ...(await setup()),
  infra,
  guard,
  prefix: PREFIX,
  recover,
}));

describe.each(["redis", "memory"])("subsidy budget in %s", (kind) => {
  const now = 1_700_000_000_000;
  const request = (over: Partial<SubsidyBudgetRequest>): SubsidyBudgetRequest => ({
    mode: "ALL_OR_NOTHING",
    budgetKey: `${kind}:route:org`,
    id: fastUuidV7(),
    amountAtoms: 60n,
    maxPerRequestAtoms: 80n,
    maxPerHourAtoms: 100n,
    nowMs: now,
    ...over,
  });

  test.each([2, 3, 7])(
    "replaying one subsidy %i times consumes the same hourly allowance as one grant",
    async (repeats) => {
      const budget = kind === "redis" ? guard : createMemoryQuotaGuard();
      const budgetKey = fastUuidV7();
      const claim = request({ budgetKey, mode: "UP_TO", amountAtoms: 20n });
      for (let i = 0; i < repeats; i++) expect(await budget.applySubsidy(claim)).toBe(20n);
      expect(
        await budget.applySubsidy(request({ budgetKey, mode: "UP_TO", amountAtoms: 80n })),
      ).toBe(80n);
      expect(
        await budget.applySubsidy(request({ budgetKey, mode: "UP_TO", amountAtoms: 1n })),
      ).toBe(0n);
      expect(
        await budget.applySubsidy(
          request({ budgetKey, mode: "UP_TO", amountAtoms: 80n, nowMs: now + HOUR_MS }),
        ),
      ).toBe(80n);
    },
  );

  test("checking an existing subsidy cannot release or replace the reserved amount", async () => {
    const budget = kind === "redis" ? guard : createMemoryQuotaGuard();
    const budgetKey = fastUuidV7();
    const claim = request({ budgetKey });
    expect(await budget.applySubsidy(claim)).toBe(60n);
    expect(await budget.applySubsidy({ ...claim, mode: "CHECK", amountAtoms: 80n })).toBe(80n);
    expect(await budget.applySubsidy(request({ budgetKey, mode: "UP_TO", amountAtoms: 80n }))).toBe(
      40n,
    );
  });

  test.each([1n, 2n, 3n, 5n, 17n])(
    "property: exact remaining hourly subsidy of %s atoms around 2^53",
    async (tail) => {
      const budget = kind === "redis" ? guard : createMemoryQuotaGuard();
      const budgetKey = fastUuidV7();
      const grant = () =>
        budget.applySubsidy(
          request({
            budgetKey,
            mode: "UP_TO",
            maxPerHourAtoms: 9_007_199_254_740_990n + tail,
            maxPerRequestAtoms: 4_503_599_627_370_495n,
            amountAtoms: 4_503_599_627_370_495n,
          }),
        );
      expect(await grant()).toBe(4_503_599_627_370_495n);
      expect(await grant()).toBe(4_503_599_627_370_495n);
      expect(await grant()).toBe(tail);
      expect(await grant()).toBe(0n);
    },
  );

  test("grants stay within the request and hourly caps and expire after an hour", async () => {
    const budget = kind === "redis" ? guard : createMemoryQuotaGuard();
    const [a, b] = [request({}), request({})];
    expect(await budget.applySubsidy(a)).toBe(60n);
    expect(await budget.applySubsidy(b)).toBe(0n);
    expect(await budget.applySubsidy(request({ mode: "CHECK", amountAtoms: 40n }))).toBe(40n);
    expect(await budget.applySubsidy({ ...a, mode: "UP_TO", amountAtoms: 90n })).toBe(80n);
    expect(await budget.applySubsidy(request({ mode: "UP_TO" }))).toBe(20n);
    expect(await budget.applySubsidy(request({ mode: "UP_TO" }))).toBe(0n);
    expect(await budget.applySubsidy(request({ nowMs: now + HOUR_MS - 1 }))).toBe(0n);
    expect(await budget.applySubsidy(request({ nowMs: now + HOUR_MS }))).toBe(60n);
  });
});

test.each([1n, 30n, 50n, 70n, 100n])(
  "property: gateway replacement preserves a previous %s atom subsidy",
  async (amount) => {
    const spend = (budget: QuotaGuard, requested = 100n) =>
      budget.applySubsidy({
        mode: "UP_TO",
        budgetKey: `shared:route:org:${amount}`,
        id: fastUuidV7(),
        amountAtoms: requested,
        maxPerRequestAtoms: 100n,
        maxPerHourAtoms: 100n,
        nowMs: Date.now(),
      });
    const first = openGuard();
    try {
      expect(await spend(first, amount)).toBe(amount);
    } finally {
      await first.close();
    }
    const second = openGuard();
    try {
      expect(await spend(second)).toBe(100n - amount);
      expect(await spend(guard)).toBe(0n);
    } finally {
      await second.close();
    }
  },
);

test("request logs set aside in Redis survive a gateway restart and stay bounded", async () => {
  const entry = (n: number) => ({ request_id: `r${n}` }) as unknown as InferenceRequestLogEntry;
  const first = createRequestLogSpool(infra.redisUrl, PREFIX);
  expect(await first.push(Array.from({ length: 10_000 }, (_, n) => entry(n)))).toBe(0);
  expect(await first.push([entry(10_000), entry(10_001)])).toBe(2);
  first.close();
  const second = createRequestLogSpool(infra.redisUrl, PREFIX);
  expect(await second.peek(1)).toEqual([entry(2)]);
  await second.acknowledge([entry(2)]);
  const tail = await second.peek(20_000);
  expect(tail).toHaveLength(9_999);
  await second.acknowledge(tail);
  expect(await second.peek(1)).toEqual([]);
  second.close();
});

test.each([{ rc: "customer-card" }, { rc: "customer-card", sc: "supplier-card", tier: 2 }])(
  "worker recovery could not persist the pricing snapshot %j",
  async (pricingSnapshot) => {
    const { item, state, charge } = await setup();
    const priced = { ...item, pricingSnapshot };
    for (let replay = 0; replay < 2; replay++) {
      await guard.settlementJournal!.record([priced], 0);
      expect(await recover(Date.now())).toEqual({ recovered: 1, refused: 0 });
      expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
      const rows =
        await infra.db`SELECT p.snapshot FROM public.usage_charges c JOIN public.pricing_snapshots p ON c.pricing_snapshot_id=p.id WHERE c.request_id=${item.requestId}::uuid`;
      expect(rows.map((r: { snapshot: unknown }) => r.snapshot)).toEqual([pricingSnapshot]);
    }
  },
);

test.each(["sweep", "single", "batch"])(
  "expired pending funds cannot be spent again during %s",
  async (path) => {
    const { item, state, charge } = await setup();
    const { organizationId, requestId } = item;
    await guard.settlementJournal!.record([item], 0);
    try {
      await guard.keepHold({
        organizationId,
        requestId,
        holdAtoms: 300n,
        actualTokens: 18n,
        ttlMs: 0,
      });
      if (path === "sweep") await guard.sweepOrphanHolds();
      const reserve = (maxEstAtoms: bigint) =>
        guard.reserve({ organizationId, requestId: fastUuidV7(), maxEstAtoms });
      const results = await Promise.all(
        path === "batch" ? [reserve(701n), reserve(701n)] : [reserve(701n)],
      );
      for (const result of results)
        expect(result).toMatchObject({ status: "REJECT", reason: "INSUFFICIENT_BALANCE" });
      expect((await state()).held).toBe(300n);
    } finally {
      await recover(Date.now());
    }
    expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
  },
);

test("a deferred payment holds funds but must not block the only inference slot", async () => {
  const { item } = await setup();
  const { organizationId, requestId } = item;
  await guard.keepHold({
    organizationId,
    requestId,
    holdAtoms: 300n,
    actualTokens: 18n,
    ttlMs: 60000,
  });
  const other = fastUuidV7();
  try {
    expect(
      (
        await guard.reserve({
          organizationId,
          requestId: other,
          maxEstAtoms: 700n,
          orgMaxConcurrency: 1,
        })
      ).status,
    ).toBe("OK");
    await guard.releaseHold(organizationId, requestId);
    expect((await guard.inspectOrgState(organizationId))?.inflight).toBe(1);
  } finally {
    await guard.releaseHold(organizationId, other);
    await guard.releaseHold(organizationId, requestId);
  }
});

test.each([1, 2, 5])(
  "replaying a committed charge %i times restores the key budget without another debit",
  async (replays) => {
    const { item, state, charge } = await setup();
    const { organizationId, requestId } = item;
    const apiKeyId = item.apiKeyId!;
    await guard.releaseHold(organizationId, requestId);
    await guard.hydrateKey({
      apiKeyId,
      windowKey: "LIFETIME",
      currency: "USD",
      spentAtoms: 0n,
      spendVersion: 0n,
    });
    const req = { organizationId, apiKeyId, requestId, maxEstAtoms: 300n, spendLimitAtoms: 300n };
    expect((await guard.reserve(req)).status).toBe("OK");
    await guard.settlementJournal!.record([item], 0);
    expect((await settleChargeBatch(infra.gatewayDb, [item])).items[0]?.status).toBe("COMMITTED");
    for (let i = 0; i < replays; i++) {
      if (i > 0) await guard.settlementJournal!.record([item], 0);
      expect(await recover(Date.now())).toEqual({ recovered: 1, refused: 0 });
      expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
    }
    expect(await guard.inspectKeySpend(apiKeyId, "LIFETIME")).toMatchObject({
      spentAtoms: 300n,
      reservedAtoms: 0n,
    });
    expect(await guard.reserve({ ...req, requestId: fastUuidV7(), maxEstAtoms: 1n })).toMatchObject(
      {
        status: "REJECT",
        reason: "KEY_SPEND_LIMIT_EXCEEDED",
      },
    );
  },
);

test.each([1, 2, 3])(
  "property: restart after reading %i log entries retains all and duplicate acknowledgments preserve the suffix",
  async (n) => {
    const prefix = PREFIX + "_crash" + n;
    const entry = (n: number) => ({ request_id: `r${n}` }) as unknown as InferenceRequestLogEntry;
    const batch = [entry(1), entry(2), entry(3)];
    const prefixBatch = batch.slice(0, n);
    const first = createRequestLogSpool(infra.redisUrl, prefix);
    try {
      await first.push(batch);
      expect(await first.peek(n)).toEqual(prefixBatch);
    } finally {
      first.close();
    }
    const second = createRequestLogSpool(infra.redisUrl, prefix);
    try {
      expect(await second.peek(3)).toEqual([entry(1), entry(2), entry(3)]);
      await second.acknowledge(prefixBatch);
      await second.acknowledge(prefixBatch);
      expect(await second.peek(3)).toEqual(batch.slice(n));
    } finally {
      second.close();
    }
  },
);

test("a failed quota sync after commit must leave recovery work until reservations and balances converge", async () => {
  const { item, state, charge } = await setup();
  const unavailableSync = new Proxy(guard, {
    get: (target, key) =>
      key === "syncSettleBatch"
        ? async () => {
            throw new Error("Redis write unavailable");
          }
        : Reflect.get(target, key),
  });
  const batcher = createSettlementBatcher(infra.gatewayDb, unavailableSync);
  expect((await batcher.submit(item)).status).toBe("COMMITTED");
  await batcher.drain();
  expect(await state()).toEqual({ cash: "700", held: 300n, charges: [charge] });
  expect(await recover(Date.now() + LEASE_OVER_MS)).toEqual({ recovered: 1, refused: 0 });
  expect(await state()).toEqual({ cash: "700", held: 0n, charges: [charge] });
  expect((await guard.inspectOrgState(item.organizationId))?.availAtoms).toBe(700n);
});

test("journal round trips user-defined pricing metrics without interpreting names as settlement fields", async () => {
  const { item } = await setup();
  const pricingSnapshot = { rc: "r", customer_metrics: { inputTokens: "1.25", constructor: "99" } };
  await guard.settlementJournal!.record([{ ...item, pricingSnapshot }], 0);
  try {
    const matches = [];
    for await (const entries of guard.settlementJournal!.scan()) {
      for (const row of entries)
        if (row.item.requestId === item.requestId) matches.push(row.item.pricingSnapshot);
    }
    expect(matches).toEqual([pricingSnapshot]);
  } finally {
    await guard.settlementJournal!.forget([item.requestId]);
    await guard.releaseHold(item.organizationId, item.requestId);
  }
});

test.each([1, 2, 5])(
  "restoring %i copies of a log across retries stores exactly one row",
  async (copies) => {
    const spool = createRequestLogSpool(infra.redisUrl, PREFIX + "_persist_" + copies);
    const writer = createRequestLogWriter({
      db: infra.gatewayDb,
      spool,
      mode: "full",
      metrics: createGatewayMetrics(),
    });
    const entry: InferenceRequestLogEntry = {
      request_id: fastUuidV7(),
      started_at: new Date().toISOString(),
      charge_id: null,
      organization_id: null,
      api_key_id: null,
      operation: "chat",
      model_public_id: "recovery-model",
      channel_id: null,
      http_status: 200,
      duration_ms: 1,
      ttft_ms: null,
      error_code: null,
      error_message: null,
      response_id: null,
      app_referer: null,
      app_title: null,
      tags: [],
      attempts: [],
      notices: [],
    };
    try {
      for (let replay = 0; replay < 2; replay++) {
        await spool.push(Array.from({ length: copies }, () => entry));
        await writer.flush();
        expect(await spool.peek(10)).toEqual([]);
        const rows =
          await infra.db`SELECT request_id FROM public.inference_request_logs WHERE request_id=${entry.request_id}::uuid`;
        expect(rows.map((row: { request_id: string }) => row.request_id)).toEqual([
          entry.request_id,
        ]);
      }
    } finally {
      await writer.close();
    }
  },
);

test("a successful journal retry acknowledges a charge even when the first write fails", async () => {
  const { item } = await setup();
  const journal = guard.settlementJournal!;
  let first = true;
  const delayedGuard = new Proxy(guard, {
    get: (target, key) =>
      key === "settlementJournal"
        ? {
            ...journal,
            async record(...args: Parameters<typeof journal.record>) {
              if (first) {
                first = false;
                throw new Error("Redis unavailable");
              }
              await journal.record(...args);
            },
          }
        : Reflect.get(target, key),
  });
  const batcher = createSettlementBatcher(unreachable(), delayedGuard, { retryWindowMs: 0 });
  let acknowledgements = 0;
  const result = await batcher.submit(item, () => {
    acknowledgements++;
  });
  expect(result.status).toBe("DEFERRED");
  expect(acknowledgements).toBe(1);
  expect(await recover(Date.now() + LEASE_OVER_MS)).toEqual({ recovered: 1, refused: 0 });
});
