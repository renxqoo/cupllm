import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  activateOrResetSubscription,
  adminAdjustWallet,
  auditBillingConservation,
  cancelOrExpireSubscription,
  createMemoryQuotaGuard,
  createRedisQuotaGuard,
  createSettlementBatcher,
  creditTopup,
  expireDueGrants,
  grantCredit,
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

function charge(ledger: Ledger, random: Random): SettlementItem {
  return {
    requestId: fastUuidV7(),
    organizationId: ledger.organizationId,
    apiKeyId: ledger.apiKeyId,
    modelId,
    operation: "chat.completions",
    status: "SETTLED",
    customerCurrency: "USD",
    customerCostAtoms: BigInt(random.pick([0, random.int(1, 50), random.int(1, 900)])),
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
      : charge(ledger, random),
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
      return (guard) => guard.syncSettle(request);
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
      return (guard) => guard.hydrateOrg(snapshot);
    },
    key: () => {
      const snapshot = keySpend();
      return (guard) => guard.hydrateKey(snapshot, "LIFETIME");
    },
    member: () => {
      const snapshot = allocation();
      return (guard) => guard.hydrateMemberAllocation(snapshot);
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
      enableEscrowLeases: false,
    });
    try {
      const operations = guardOperations(random);
      for (const snapshot of operations.opening()) {
        await memory.hydrateOrg(snapshot);
        await remote.hydrateOrg(snapshot);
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
    enableEscrowLeases: false,
  });
  try {
    for (const guard of [memory, remote]) {
      await guard.hydrateOrg({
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
