import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  activateOrResetSubscription,
  adminAdjustWallet,
  admitWithHydration,
  auditBillingConservation,
  cancelOrExpireSubscription,
  createMemoryQuotaGuard,
  createRedisQuotaGuard,
  createSettlementBatcher,
  creditTopup,
  expireDueGrants,
  grantCredit,
  grantCreditInTx,
  hydrateOrgBalance,
  settleChargeBatch,
  refundUsageCharge,
  type HydratedOrgBalance,
  type QuotaGuard,
  type ReserveRequest,
  type SettlementBatcher,
  type SettlementItem,
  type SyncSettleRequest,
} from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { forEachSeed, type Random } from "../support/random.ts";
import { seedBillingOrg, seedBillingPlan, startIsolatedPgRedis, waitFor } from "./v6-test-infra.ts";

let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>>;
let redis: QuotaGuard;
let batcher: SettlementBatcher;
let modelId: string;
let organizations = 0;

beforeAll(async () => {
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-ledger-properties-",
    pgUser: "ledger_properties_pg",
    dbName: "stg_ledger_properties",
  });
  modelId = fastUuidV7();
  await infra.db`INSERT INTO public.models (id, public_id, display_name, provider_family) VALUES (${modelId}::uuid, 'ledger-model', 'Ledger Model', 'openai')`;
  redis = createRedisQuotaGuard(infra.redisUrl, {
    keyPrefix: "stg_ledger",
    defaultGwId: "gw-ledger",
  });
  batcher = createSettlementBatcher(infra.gatewayDb, redis, { lowLoadFlushMs: 1 });
  await waitFor(async () => ((await redis.ping()) ? true : null), 3_000);
});

afterAll(async () => {
  await batcher?.drain();
  await redis?.close();
  await infra?.stop();
});

type Ledger = {
  organizationId: string;
  apiKeyId: string;
  planId: string;
  charges: { chargeId: string; remaining: bigint }[];
  settled: SettlementItem[];
  subscriptionId: string | null;
};
type Operation = { name: string; run: () => Promise<unknown>; repeatable: boolean };

function charge(
  ledger: Pick<Ledger, "organizationId" | "apiKeyId">,
  customerCostAtoms: bigint,
): SettlementItem {
  return {
    requestId: fastUuidV7(),
    organizationId: ledger.organizationId,
    apiKeyId: ledger.apiKeyId,
    modelId,
    operation: "chat.completions",
    status: "SETTLED",
    customerCurrency: "USD",
    customerCostAtoms,
  };
}

function ledgerOperation(ledger: Ledger, random: Random): Operation {
  const { organizationId } = ledger;
  const idempotencyKey = fastUuidV7();
  const atoms = BigInt(random.int(1, 800));
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  const { consoleDb, workerDb } = infra;
  const subscription = {
    organizationId,
    planId: ledger.planId,
    allowanceAtoms: atoms,
    periodStart: past,
    periodEnd: soon,
    nextAllowanceResetAt: soon,
    idempotencyKey,
  };
  const operations: Operation[] = [
    {
      name: "topup",
      repeatable: true,
      run: () =>
        creditTopup(consoleDb, redis, {
          organizationId,
          cashAtoms: atoms,
          bonusAtoms: atoms / 3n,
          bonusExpiresAt: soon,
          idempotencyKey,
        }),
    },
    {
      name: "grant",
      repeatable: true,
      run: () =>
        grantCredit(consoleDb, redis, {
          organizationId,
          source: "ADMIN_GRANT",
          amountAtoms: atoms,
          expiresAt: random.pick([past, soon, null]),
          idempotencyKey,
        }),
    },
    {
      name: "adjust",
      repeatable: true,
      run: () =>
        adminAdjustWallet(consoleDb, redis, {
          organizationId,
          cashDeltaAtoms: atoms,
          reason: "property",
          idempotencyKey,
        }),
    },
    { name: "expire", repeatable: true, run: () => expireDueGrants(workerDb, redis) },
    {
      name: "subscribe",
      repeatable: false,
      run: async () => {
        const result = await activateOrResetSubscription(workerDb, redis, {
          ...subscription,
          mode: ledger.subscriptionId ? "RESET" : "ACTIVATE",
        });
        ledger.subscriptionId = result.subscriptionId;
      },
    },
  ];
  const { subscriptionId } = ledger;
  if (subscriptionId)
    operations.push({
      name: "unsubscribe",
      repeatable: false,
      run: async () => {
        await cancelOrExpireSubscription(workerDb, redis, {
          organizationId,
          subscriptionId,
          status: "CANCELLED",
          idempotencyKey,
        });
        ledger.subscriptionId = null;
      },
    });
  const batch = random.times(1, 4, () =>
    ledger.settled.length && random.chance(0.2)
      ? random.pick(ledger.settled)
      : charge(ledger, BigInt(random.pick([0, random.int(1, 50), random.int(1, 900)]))),
  );
  const settle: Operation = {
    name: "settle",
    repeatable: true,
    run: async () => {
      const items = await Promise.all(batch.map((item) => batcher.submit(item)));
      for (const [index, item] of items.entries()) {
        if (item.status === "ERROR") throw new Error(item.error);
        if (item.status !== "COMMITTED" || !item.chargeId) continue;
        const source = batch[index]!;
        expect(item.subDeductedAtoms + item.grantDeductedAtoms + item.cashDeductedAtoms).toBe(
          source.customerCostAtoms,
        );
        ledger.settled.push(source);
        ledger.charges.push({ chargeId: item.chargeId, remaining: source.customerCostAtoms });
      }
    },
  };
  operations.push(settle, settle, settle);
  const refundable = ledger.charges.filter(({ remaining }) => remaining > 0n);
  if (refundable.length) {
    const target = random.pick(refundable);
    const amountAtoms = BigInt(random.int(1, Number(target.remaining)));
    operations.push({
      name: "refund",
      repeatable: true,
      run: async () => {
        const result = await refundUsageCharge(consoleDb, redis, {
          chargeId: target.chargeId,
          amountAtoms,
          reason: "property",
          idempotencyKey,
        });
        if (result.applied) target.remaining -= amountAtoms;
      },
    });
  }
  return random.pick(operations);
}

test("property: any sequence of wallet operations conserves money and a repeated operation changes nothing", async () => {
  const exercised = new Set<string>();
  await forEachSeed(12, async (random) => {
    const { orgId, keyId } = await seedBillingOrg(infra.db, ++organizations, "USD");
    const ledger: Ledger = {
      organizationId: orgId,
      apiKeyId: keyId,
      planId: await seedBillingPlan(infra.db, "USD", 500n),
      charges: [],
      settled: [],
      subscriptionId: null,
    };
    const history: string[] = [];
    let version = 0n;
    for (let step = 0; step < 25; step++) {
      const operation = ledgerOperation(ledger, random);
      history.push(operation.name);
      exercised.add(operation.name);
      await operation.run();
      const state = await redis.inspectOrgState(orgId);
      expect(state?.balanceVersion ?? 0n, history.join(" ")).toBeGreaterThanOrEqual(version);
      version = state?.balanceVersion ?? 0n;
      if (operation.repeatable && random.chance(0.4)) {
        await operation.run();
        expect((await redis.inspectOrgState(orgId))?.availAtoms, history.join(" ")).toBe(
          state?.availAtoms,
        );
      }
      const report = await auditBillingConservation(infra.db, redis);
      expect(report.violations, history.join(" ")).toEqual([]);
    }
    expect(ledger.charges.length).toBeGreaterThan(0);
  });
  expect([...exercised].toSorted()).toEqual([
    "adjust",
    "expire",
    "grant",
    "refund",
    "settle",
    "subscribe",
    "topup",
    "unsubscribe",
  ]);
}, 120_000);

test("property: concurrent settlements, refunds and credits of one organization conserve money", async () => {
  await forEachSeed(10, async (random) => {
    const { orgId, keyId } = await seedBillingOrg(infra.db, ++organizations, "USD");
    const ledger: Ledger = {
      organizationId: orgId,
      apiKeyId: keyId,
      planId: "",
      charges: [],
      settled: [],
      subscriptionId: null,
    };
    const history: string[] = [];
    for (let round = 0; round < 4; round++) {
      const operations = Array.from({ length: 12 }, () => ledgerOperation(ledger, random)).filter(
        ({ name }) => name !== "subscribe",
      );
      const refund = operations.find(({ name }) => name === "refund");
      const independent = operations.filter(
        (operation) => operation.name !== "refund" || operation === refund,
      );
      history.push(independent.map(({ name }) => name).join("+"));
      await Promise.all(independent.map(({ run }) => run()));
      const report = await auditBillingConservation(infra.db, redis);
      expect(report.violations, history.join(" ")).toEqual([]);
    }
    expect(ledger.charges.length).toBeGreaterThan(0);
  });
}, 120_000);

async function fundedAccount() {
  const { orgId, keyId } = await seedBillingOrg(infra.db, ++organizations, "USD");
  await creditTopup(infra.consoleDb, redis, {
    organizationId: orgId,
    cashAtoms: 1000n,
    idempotencyKey: fastUuidV7(),
  });
  return { organizationId: orgId, apiKeyId: keyId };
}

test.each([1n, 299n, 300n, 301n])(
  "property: settlement queued behind a new %s atom grant sees it before spending cash",
  async (amountAtoms) => {
    const { db } = infra;
    const account = await fundedAccount();
    const { organizationId: orgId } = account;

    const item = charge(account, 300n);
    expect(
      (
        await admitWithHydration(db, redis, {
          ...account,
          maxEstAtoms: 300n,
          requestId: item.requestId,
        })
      ).status,
    ).toBe("OK");

    let payment: ReturnType<typeof batcher.submit> | undefined;
    await db.begin(async (tx) => {
      await grantCreditInTx(tx, {
        organizationId: orgId,
        source: "ADMIN_GRANT",
        amountAtoms,
        idempotencyKey: `grant-${orgId}`,
      });
      payment = batcher.submit(item);
      await waitFor(async () => {
        const [waiter] = await tx`SELECT 1 FROM pg_locks
              WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
        return waiter;
      });
    });
    const used = amountAtoms < 300n ? amountAtoms : 300n;
    expect(await payment).toMatchObject({
      status: "COMMITTED",
      grantDeductedAtoms: used,
      cashDeductedAtoms: 300n - used,
    });
    expect((await batcher.submit(item)).status).toBe("ALREADY_SETTLED");
    expect((await auditBillingConservation(db, redis)).violations).toEqual([]);
  },
);

test.each([null, "LIFETIME"])(
  "property: interleaved organizations keep their first 50 request IDs in order and debit every charge (key window %s)",
  async (spendWindowKey) => {
    const hot = await fundedAccount();
    const other = await fundedAccount();
    const first = Array.from({ length: 50 }, () => charge(hot, 7n)).reverse();
    const start = charge(other, 13n);
    const end = charge(other, 27n);
    const items = [start, ...first.slice(0, 25), end, ...first.slice(25), charge(hot, 19n)];
    const result = await settleChargeBatch(
      infra.gatewayDb,
      items.map((item) => ({ ...item, spendWindowKey })),
    );
    for (const balance of result.orgSnapshots.values()) await redis.syncBalance(balance);
    for (const key of result.keySpendSnapshots.values()) await redis.hydrateKey(key);
    expect(result.items.filter((item) => item.status === "COMMITTED")).toHaveLength(53);
    for (const [account, ids, count, spent] of [
      [hot, first.map((item) => item.requestId), 51, 369],
      [other, [start.requestId, end.requestId], 2, 40],
    ] as const) {
      const rows = await infra.db`
        SELECT t.batch_request_ids, t.batch_count, t.cash_delta_atoms::text AS delta,
               w.cash_atoms::text AS cash, k.window_key, k.spent_atoms::text AS spent
        FROM public.wallet_transactions t
        JOIN public.wallets w USING (organization_id)
        LEFT JOIN public.api_key_spend_buckets k ON k.api_key_id = ${account.apiKeyId}::uuid
        WHERE t.organization_id = ${account.organizationId}::uuid AND t.kind = 'USAGE_BATCH'`;
      expect([...rows]).toEqual([
        {
          batch_request_ids: ids,
          batch_count: count,
          delta: String(-spent),
          cash: String(1000 - spent),
          window_key: spendWindowKey,
          spent: spendWindowKey ? String(spent) : null,
        },
      ]);
    }
    expect((await auditBillingConservation(infra.db, redis)).violations).toEqual([]);
  },
);

test("property: same-month mixed retries preserve the original charge and debit only new siblings", async () => {
  const { db } = infra;
  const account = await fundedAccount();
  const { organizationId: orgId } = account;

  const original = charge(account, 103n);
  const [first] = (await settleChargeBatch(db, [original])).items;
  expect(first!.status).toBe("COMMITTED");
  let remaining = 897n;
  for (const index of [0, 1, 2]) {
    const items = [charge(account, 7n), charge(account, 13n)];
    items.splice(index, 0, { ...original, customerCostAtoms: 211n });
    const { items: results } = await settleChargeBatch(db, items);
    expect(results.map((r) => r.requestId)).toEqual(items.map((r) => r.requestId));
    expect(results[index]).toMatchObject({
      chargeId: first!.chargeId,
      status: "ALREADY_SETTLED",
      cashDeductedAtoms: 103n,
    });
    expect(results.filter((r) => r.status === "COMMITTED").map((r) => r.cashDeductedAtoms)).toEqual(
      [7n, 13n],
    );
    remaining -= 20n;
    expect((await hydrateOrgBalance(db, orgId)).cashAtoms).toBe(remaining);
  }
  await redis.syncBalance(await hydrateOrgBalance(db, orgId));
  expect((await auditBillingConservation(db, redis)).violations).toEqual([]);
});

const guardOrganizations = ["o1", "o2"];
const guardUsers = ["u1", "u2"];
const guardModels = ["m1", "m2"];
const guardKeys = guardOrganizations.flatMap((organization) => [
  `${organization}k1`,
  `${organization}k2`,
]);

function withoutClock(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutClock);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => !["nowMs", "reservedAtMs", "expiresAtMs", "rateLimit"].includes(name))
      .map(([name, item]) => [name, withoutClock(item)]),
  );
}

function guardOperations(random: Random) {
  let version = 1;
  const amount = (low: number, high: number) => random.int(low / 50, high / 50) * 50;
  const requests: { organizationId: string; requestId: string }[] = [];
  const limits = {
    orgMaxConcurrency: random.chance(0.3) ? random.int(1, 5) : undefined,
    keyMaxConcurrency: random.chance(0.3) ? random.int(1, 4) : undefined,
    orgModelMaxConcurrency: random.chance(0.3) ? random.int(1, 4) : undefined,
    keyModelMaxConcurrency: random.chance(0.3) ? random.int(1, 3) : undefined,
  };
  const nextVersion = () => BigInt(random.chance(0.8) ? version++ : random.int(0, version));
  const balance = (organizationId = random.pick(guardOrganizations)): HydratedOrgBalance => {
    const exactAvailAtoms = BigInt(
      random.pick([amount(-50, 50), amount(100, 1500), amount(100, 4900)]),
    );
    return {
      organizationId,
      currency: "USD",
      cashAtoms: exactAvailAtoms,
      grantAtoms: 0n,
      subscriptionAtoms: 0n,
      exactAvailAtoms,
      balanceVersion: nextVersion(),
      hydratedAsOfMs: 1_780_000_000_000 + version,
      nextExpiryMs: 0,
      frozenDebt: random.chance(0.05),
    };
  };
  const keySpend = (organizationId = random.pick(guardOrganizations)) => ({
    apiKeyId: organizationId + random.pick(["k1", "k2"]),
    windowKey: "LIFETIME",
    currency: "USD" as const,
    spentAtoms: BigInt(amount(0, 300)),
    spendVersion: nextVersion(),
  });
  const allocation = (organizationId = random.pick(guardOrganizations)) => ({
    organizationId,
    userId: random.pick(guardUsers),
    currency: "USD" as const,
    allocatedAtoms: BigInt(amount(100, 500)),
    spentAtoms: BigInt(amount(0, 100)),
    allocationVersion: nextVersion(),
    expiresAtMs: 0,
    revoked: random.chance(0.08),
  });
  const reserve = (organizationId = random.pick(guardOrganizations)): ReserveRequest => {
    const requestId =
      requests.length && random.chance(0.05)
        ? random.pick(requests).requestId
        : `r${requests.length}`;
    requests.push({ organizationId, requestId });
    return {
      organizationId,
      requestId,
      apiKeyId: random.chance(0.9) ? organizationId + random.pick(["k1", "k2"]) : undefined,
      keyHash: random.chance(0.3) ? random.pick(["h1", "h2"]) : undefined,
      gwId: "g1",
      maxEstAtoms: BigInt(random.pick([0, amount(50, 200), amount(50, 900)])),
      minBalanceAtoms: BigInt(random.pick([0, amount(0, 100)])),
      ttlMs: 600_000,
      spendLimitAtoms: random.chance(0.5) ? BigInt(amount(0, 1500)) : null,
      spendLimitWindow: "LIFETIME",
      memberUserId: random.chance(0.5) ? random.pick(guardUsers) : undefined,
      modelId: random.pick(guardModels),
      ...limits,
    };
  };
  const held = () =>
    requests.length && random.chance(0.95)
      ? random.pick(requests.slice(-6))
      : { organizationId: random.pick(guardOrganizations), requestId: "unknown" };
  const settle = (): SyncSettleRequest => {
    const { organizationId, requestId } = held();
    return {
      organizationId,
      requestId,
      orgBalance: balance(organizationId),
      keySpend: random.chance(0.6) ? keySpend(organizationId) : undefined,
      keySpendWindow: "LIFETIME",
      memberAllocation: random.chance(0.3) ? allocation(organizationId) : undefined,
    };
  };
  const steps: Record<string, () => (guard: QuotaGuard) => Promise<unknown>> = {
    reserve: () => {
      const request = reserve();
      return (guard) => guard.reserve(request);
    },
    settle: () => {
      const request = settle();
      return (guard) => guard.syncSettleBatch([request]).then((res) => res[0]!);
    },
    settleBatch: () => {
      const batch = random.times(2, 5, settle);
      return (guard) => guard.syncSettleBatch(batch);
    },
    release: () => {
      const { organizationId, requestId } = held();
      return (guard) => guard.releaseHold(organizationId, requestId);
    },
    topUp: () => {
      const { organizationId, requestId } = held();
      const atoms = BigInt(amount(0, 200));
      const options = {
        minBalanceAtoms: BigInt(random.pick([0, 50])),
        spendLimitAtoms: random.chance(0.4) ? BigInt(amount(0, 1500)) : null,
      };
      return (guard) => guard.topUpHold(organizationId, requestId, atoms, options);
    },
    organization: () => {
      const snapshot = balance();
      return (guard) => guard.syncBalance(snapshot);
    },
    key: () => {
      const snapshot = keySpend();
      return (guard) => guard.hydrateKey(snapshot, "LIFETIME");
    },
    member: () => {
      const snapshot = allocation();
      return (guard) => guard.syncMemberAllocation(snapshot);
    },
    revoke: () => {
      const hash = random.pick(["h1", "h2"]);
      return (guard) => guard.revokeKeyTombstone(hash);
    },
    restore: () => {
      const hash = random.pick(["h1", "h2"]);
      return (guard) => guard.clearKeyTombstone(hash);
    },
  };
  const frequent = ["reserve", "reserve", "reserve", "key", "member", "member", "member", "topUp"];
  const names = Object.keys(steps).concat(frequent);
  return {
    opening: () =>
      guardOrganizations.map((organizationId) => ({
        ...balance(organizationId),
        exactAvailAtoms: BigInt(amount(500, 4900)),
        frozenDebt: false,
      })),
    next: () => {
      const name = random.pick(names);
      return { name, run: steps[name]!() };
    },
  };
}

async function guardState(guard: QuotaGuard) {
  return {
    organizations: await Promise.all(guardOrganizations.map((id) => guard.inspectOrgState(id))),
    keys: await Promise.all(guardKeys.map((id) => guard.inspectKeySpend(id, "LIFETIME"))),
    members: await Promise.all(
      guardOrganizations.flatMap((organization) =>
        guardUsers.map((user) => guard.inspectMemberAllocation(organization, user)),
      ),
    ),
    held: (await guard.listActiveHoldOrgs()).toSorted(),
  };
}

test("property: the Redis quota guard and the in-memory guard answer and count alike", async () => {
  const accepted = new Set<string>();
  await forEachSeed(60, async (random, seed) => {
    const memory = createMemoryQuotaGuard();
    const remote = createRedisQuotaGuard(infra.redisUrl, {
      keyPrefix: `stg_parity_${seed}`,
    });
    try {
      const operations = guardOperations(random);
      for (const snapshot of operations.opening()) {
        await memory.syncBalance(snapshot);
        await remote.syncBalance(snapshot);
      }
      const history: string[] = [];
      for (let step = 0; step < 50; step++) {
        const { name, run } = operations.next();
        history.push(name);
        const expected = withoutClock(await run(memory));
        expect(withoutClock(await run(remote)), history.join(" ")).toEqual(expected);
        expect(await guardState(remote), history.join(" ")).toEqual(await guardState(memory));
        if (name === "reserve") accepted.add(String(Object(expected).status));
      }
    } finally {
      await remote.close();
      await memory.close();
    }
  });
  expect([...accepted].toSorted()).toContain("OK");
  expect([...accepted].toSorted()).toContain("REJECT");
}, 120_000);

test("counted requests and reservations share one rate in both quota guards", async () => {
  const memory = createMemoryQuotaGuard();
  const remote = createRedisQuotaGuard(infra.redisUrl, {
    keyPrefix: "stg_counted",
  });
  try {
    for (const guard of [memory, remote]) {
      await guard.syncBalance({
        organizationId: "o1",
        currency: "USD",
        cashAtoms: 1000n,
        grantAtoms: 0n,
        subscriptionAtoms: 0n,
        exactAvailAtoms: 1000n,
        balanceVersion: 1n,
        hydratedAsOfMs: 1_780_000_000_000,
        nextExpiryMs: 0,
        frozenDebt: false,
      });
      const count = (apiKeyId: string, orgRpmLimit: number, rpmLimit: number) =>
        guard.countRequest({ organizationId: "o1", apiKeyId, orgRpmLimit, rpmLimit });
      const reserve = (requestId: string) =>
        guard.reserve({
          organizationId: "o1",
          requestId,
          apiKeyId: "k1",
          maxEstAtoms: 1n,
          orgRpmLimit: 5,
          rpmLimit: 3,
        });
      expect(await count("k1", 0, 0)).toEqual({ allowed: true });
      expect(await count("k1", 5, 3)).toEqual({ allowed: true });
      expect((await reserve("r1")).status).toBe("OK");
      expect(await count("k1", 5, 3)).toEqual({ allowed: true });
      expect(await count("k1", 5, 3)).toMatchObject({
        allowed: false,
        rateLimit: { scope: "api_key", limitKind: "rpm", limitValue: 3 },
      });
      expect(await reserve("r2")).toMatchObject({ status: "REJECT", reason: "RATE_LIMIT_RPM" });
      expect(await count("k2", 5, 0)).toEqual({ allowed: true });
      expect(await count("k2", 5, 0)).toEqual({ allowed: true });
      expect(await count("k2", 5, 0)).toMatchObject({
        allowed: false,
        rateLimit: { scope: "org", limitValue: 5 },
      });
    }
  } finally {
    await remote.close();
    await memory.close();
  }
});

const safeAtoms = (1n << 52n) - 1n;

async function cashState({
  organizationId,
  apiKeyId,
}: {
  organizationId: string;
  apiKeyId: string;
}) {
  const [state] = await infra.db`
    SELECT w.cash_atoms::text AS cash, w.balance_version::text, k.spent_atoms::text AS spent,
           k.spend_version::text, (SELECT count(*)::int FROM public.usage_charges
             WHERE organization_id = w.organization_id) AS charges,
           (SELECT sum(cash_delta_atoms)::text FROM public.wallet_transactions
             WHERE organization_id = w.organization_id AND kind = 'USAGE_BATCH') AS delta
    FROM public.wallets w
    LEFT JOIN public.api_key_spend_buckets k ON k.api_key_id = ${apiKeyId}::uuid
    WHERE w.organization_id = ${organizationId}::uuid`;
  return state;
}

test("property: a key spend overflow rolls back the charge and wallet even on retry", async () => {
  await forEachSeed(6, async (random, seed) => {
    const { orgId, keyId } = await seedBillingOrg(infra.db, ++organizations, "USD");
    const account = { organizationId: orgId, apiKeyId: keyId };
    const topup = (cashAtoms: bigint) =>
      creditTopup(infra.consoleDb, null, {
        organizationId: orgId,
        cashAtoms,
        idempotencyKey: fastUuidV7(),
      });
    const debit = (amount: bigint) => ({ ...charge(account, amount), spendWindowKey: "LIFETIME" });
    const room = BigInt(random.int(1, 200));
    const excess = seed === 1 ? 1n : BigInt(random.int(2, 500));
    await topup(safeAtoms);
    expect(
      (await settleChargeBatch(infra.gatewayDb, [debit(safeAtoms - room)])).items[0]?.status,
    ).toBe("COMMITTED");
    await topup(1000n);
    const before = await cashState(account);
    expect(before).toMatchObject({
      cash: String(room + 1000n),
      spent: String(safeAtoms - room),
      charges: 1,
    });
    const rejected = debit(room + excess);
    for (let i = 0; i < 2; i++) {
      const { items } = await settleChargeBatch(infra.gatewayDb, [rejected]);
      expect(items[0]).toMatchObject({ status: "ERROR", errorCode: "ATOMS_OVERFLOW" });
      expect(await cashState(account)).toEqual(before);
    }
    expect((await settleChargeBatch(infra.gatewayDb, [debit(room)])).items[0]?.status).toBe(
      "COMMITTED",
    );
    expect(await cashState(account)).toMatchObject({
      cash: "1000",
      spent: String(safeAtoms),
      charges: 2,
      delta: String(-safeAtoms),
    });
  });
});

test("property: a wallet still above 52 bits after settlement cannot commit a partial debit", async () => {
  await forEachSeed(4, async (random, seed) => {
    const { orgId, keyId } = await seedBillingOrg(infra.db, ++organizations, "USD");
    const account = { organizationId: orgId, apiKeyId: keyId };
    const cost = BigInt(random.int(1, 1000));
    const initial = safeAtoms + cost + (seed === 1 ? 1n : BigInt(random.int(2, 500)));
    await infra.db`UPDATE public.wallets SET cash_atoms = ${initial.toString()}::bigint WHERE organization_id = ${orgId}::uuid`;
    try {
      const before = await cashState(account);
      expect(before).toMatchObject({ cash: String(initial), charges: 0 });
      const { items } = await settleChargeBatch(infra.gatewayDb, [charge(account, cost)]);
      expect(items[0]).toMatchObject({ status: "ERROR", errorCode: "ATOMS_OVERFLOW" });
      expect(await cashState(account)).toEqual(before);
    } finally {
      await infra.db`UPDATE public.wallets SET cash_atoms = 0 WHERE organization_id = ${orgId}::uuid`;
    }
  });
});
