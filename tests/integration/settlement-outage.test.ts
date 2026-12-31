import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  auditBillingConservation,
  createRedisQuotaGuard,
  createSettlementBatcher,
  creditTopup,
  hydrateOrgBalance,
  recoverPendingSettlements,
  type QuotaGuard,
  type SettlementItem,
} from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import type { SQL } from "bun";
import { seedBillingOrg, startIsolatedPgRedis, waitFor } from "./v6-test-infra.ts";

let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>>;
let quotaGuard: QuotaGuard;
const modelId = fastUuidV7();
let organizations = 0;

beforeAll(async () => {
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-settlement-outage-",
    pgUser: "settlement_outage_pg",
    dbName: "stg_settlement_outage",
  });
  quotaGuard = createRedisQuotaGuard(infra.redisUrl, {
    keyPrefix: "stg_outage",
  });
  await infra.db`INSERT INTO public.models (id, public_id, display_name, provider_family) VALUES (${modelId}::uuid, 'outage-model', 'Outage Model', 'openai')`;
});

afterAll(async () => {
  await quotaGuard?.close();
  await infra?.stop();
});

const connectionLost = () =>
  Object.assign(new Error("Connection closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });

function unreliable(
  beforeBegin: (isolation: string) => void,
  afterCommit: () => void = () => undefined,
): SQL {
  return new Proxy(infra.gatewayDb, {
    get(target, key) {
      if (key !== "begin") return Reflect.get(target, key);
      return async (isolation: string, run: (tx: SQL) => Promise<unknown>) => {
        beforeBegin(isolation);
        const result = await target.begin(isolation, run);
        afterCommit();
        return result;
      };
    },
  });
}

async function setup(cashAtoms: bigint, cost = 300n) {
  organizations += 1;
  const { orgId, keyId } = await seedBillingOrg(infra.db, organizations, "USD");
  const item: SettlementItem = {
    requestId: fastUuidV7(),
    organizationId: orgId,
    apiKeyId: keyId,
    modelId,
    operation: "chat",
    status: "SETTLED",
    customerCurrency: "USD",
    customerCostAtoms: cost,
  };
  await creditTopup(infra.consoleDb, quotaGuard, {
    organizationId: orgId,
    cashAtoms,
    idempotencyKey: `topup-${orgId}`,
  });
  await quotaGuard.syncBalance(await hydrateOrgBalance(infra.db, orgId));
  const lease = await quotaGuard.reserve({
    organizationId: orgId,
    requestId: item.requestId,
    maxEstAtoms: 500n,
  });
  expect(lease.status).toBe("OK");
  const cash = async () => {
    const [row] = await infra.db<{ cash: string }[]>`
      SELECT cash_atoms::text AS cash FROM public.wallets WHERE organization_id = ${orgId}::uuid
    `;
    return BigInt(row!.cash);
  };
  const held = async () => (await quotaGuard.inspectOrgState(orgId))?.reservedAtoms;
  return { item, cash, held };
}

for (const cost of [1n, 300n, 500n]) {
  test(`property: an outage before commit retains the exact ${cost}-atom debt`, async () => {
    const { item, cash, held } = await setup(1_000n, cost);
    let failures = 0;
    let down = true;
    const db = unreliable(() => {
      if (!down) return;
      failures += 1;
      throw connectionLost();
    });
    const batcher = createSettlementBatcher(db, quotaGuard, { lowLoadFlushMs: 1 });
    const settlement = batcher.submit(item);
    try {
      await waitFor(async () => (failures >= 2 ? true : null), 5_000);
      expect(await cash()).toBe(1_000n);
      expect(await held()).toBe(cost);
      down = false;
      expect(await settlement).toMatchObject({ status: "COMMITTED", cashDeductedAtoms: cost });
      expect(await cash()).toBe(1_000n - cost);
      expect(await held()).toBe(0n);
    } finally {
      down = false;
      await batcher.drain();
    }
    expect((await auditBillingConservation(infra.db)).ok).toBe(true);
  });

  test(`property: losing the commit reply still debits ${cost} atoms exactly once`, async () => {
    const { item, cash, held } = await setup(1_000n, cost);
    let commits = 0;
    const db = unreliable(
      () => undefined,
      () => {
        commits += 1;
        if (commits === 1) throw connectionLost();
      },
    );
    const batcher = createSettlementBatcher(db, quotaGuard, { lowLoadFlushMs: 1 });
    try {
      expect(await batcher.submit(item)).toMatchObject({
        status: "ALREADY_SETTLED",
        cashDeductedAtoms: cost,
      });
      expect(await cash()).toBe(1_000n - cost);
      expect(await held()).toBe(0n);
    } finally {
      await batcher.drain();
    }
  });
}

const redisDown = (): QuotaGuard => {
  const fail = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  const journal = { record: fail, forget: fail, scan: quotaGuard.settlementJournal!.scan };
  return new Proxy(quotaGuard, {
    get: (target, key) => (key === "settlementJournal" ? journal : Reflect.get(target, key)),
  });
};

test.each([1n, 300n, 500n])(
  "property: dual outage must not retry a %s-atom charge from memory",
  async (cost) => {
    const { item, cash, held } = await setup(1_000n, cost);
    const lines: string[] = [];
    let attempts = 0;
    const batcher = createSettlementBatcher(
      unreliable((isolation) => {
        if (!isolation.includes("read only")) attempts += 1;
        throw connectionLost();
      }),
      redisDown(),
      { lowLoadFlushMs: 1 },
    );
    const log = console.error;
    console.error = (line: string) => void lines.push(line);
    try {
      expect(await batcher.submit(item)).toMatchObject({
        status: "ERROR",
        chargeId: null,
        errorCode: "SETTLEMENT_ERROR",
      });
      await batcher.drain();
    } finally {
      console.error = log;
    }
    expect(attempts).toBe(1);
    expect(lines.map((line) => JSON.parse(line))).toMatchObject([
      {
        event: "settlement_lost",
        item: {
          requestId: item.requestId,
          customerCostAtoms: String(cost),
          customerCurrency: "USD",
        },
      },
    ]);
    expect(await cash()).toBe(1_000n);
    expect(await held()).toBe(0n);
  },
);

test("a delivered charge is left to the worker if Redis returns before PostgreSQL", async () => {
  const { item, cash } = await setup(1_000n);
  const journal = quotaGuard.settlementJournal!;
  let refusals = 2;
  const flaky = {
    ...journal,
    record: async (...args: Parameters<typeof journal.record>) => {
      if (refusals-- > 0) throw new Error("connect ECONNREFUSED");
      return journal.record(...args);
    },
  };
  const guard = new Proxy(quotaGuard, {
    get: (target, key) => (key === "settlementJournal" ? flaky : Reflect.get(target, key)),
  });
  const batcher = createSettlementBatcher(
    unreliable(() => {
      throw connectionLost();
    }),
    guard,
    { lowLoadFlushMs: 1, retryWindowMs: 0 },
  );
  expect(await batcher.submit(item)).toMatchObject({ status: "DEFERRED" });
  await batcher.drain();
  expect(await cash()).toBe(1_000n);
  const leaseOverMs = Date.now() + 60_000;
  expect(await recoverPendingSettlements(infra.workerDb, quotaGuard, leaseOverMs)).toEqual({
    recovered: 1,
    refused: 0,
  });
  expect(await cash()).toBe(700n);
});

test("the batcher reports the database as down until it answers again", async () => {
  const { item } = await setup(1_000n);
  let down = true;
  const db = new Proxy(infra.gatewayDb, {
    get(target, key) {
      if (key !== "begin" || !down) return Reflect.get(target, key);
      return async () => {
        throw connectionLost();
      };
    },
    apply: (target, self, args) =>
      down ? Promise.reject(connectionLost()) : Reflect.apply(target, self, args),
  });
  const batcher = createSettlementBatcher(db, redisDown(), { lowLoadFlushMs: 1 });
  expect(await batcher.databaseReady()).toBe(true);
  expect(await batcher.submit(item)).toMatchObject({ status: "ERROR" });
  expect(await batcher.databaseReady()).toBe(false);
  down = false;
  await waitFor(async () => ((await batcher.databaseReady()) ? true : null), 5_000);
  await batcher.drain();
});

test("a charge the database refuses is kept with its hold instead of being retried at once", async () => {
  const { item, held } = await setup(1_000n);
  let attempts = 0;
  const batcher = createSettlementBatcher(
    unreliable((isolation) => {
      if (!isolation.includes("read only")) attempts += 1;
    }),
    quotaGuard,
    { lowLoadFlushMs: 1 },
  );
  const refused = { ...item, modelId: "not-a-uuid" };
  expect(await batcher.submit(refused)).toMatchObject({
    status: "DEFERRED",
    errorCode: "22P02",
  });
  expect(attempts).toBe(1);
  expect(await held()).toBe(300n);
  await batcher.drain();
});
