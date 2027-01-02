import { expect, test } from "bun:test";
import {
  BILLING_LUA_SCRIPTS,
  createRedisQuotaGuard,
  QuotaUnavailableError,
  type QuotaGuard,
  type SettlementItem,
} from "@gateway/billing";
import { RedisClient } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startIsolatedRedis } from "../../scripts/bench-prod-runtime.ts";
import { forEachSeed } from "../support/random.ts";

async function metadataCommands(client: RedisClient) {
  const info = String(await client.send("INFO", ["commandstats"]));
  expect(info).toContain("# Commandstats");
  const calls = Object.fromEntries(
    [...info.matchAll(/^cmdstat_(hexists|sadd|hdel|hset|zadd|hget|hmget):calls=(\d+)/gm)].map(
      (m) => [m[1]!, Number(m[2])],
    ),
  );
  return {
    registrations: (calls.hexists ?? 0) + (calls.sadd ?? 0),
    reads: (calls.hget ?? 0) + (calls.hmget ?? 0),
    deletes: calls.hdel ?? 0,
    writes: calls.hset ?? 0,
    renewals: calls.zadd ?? 0,
  };
}

function balance(organizationId: string) {
  return {
    organizationId,
    currency: "USD" as const,
    cashAtoms: 100_000n,
    grantAtoms: 0n,
    subscriptionAtoms: 0n,
    exactAvailAtoms: 100_000n,
    balanceVersion: 1n,
    hydratedAsOfMs: Date.now(),
    nextExpiryMs: 0,
    frozenDebt: false,
  };
}

async function withRedis(run: (client: RedisClient, url: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "settlement-redis-"));
  const server = await startIsolatedRedis(dir, true).catch(async (error: unknown) => {
    await rm(dir, { recursive: true, force: true });
    throw error;
  });
  const client = new RedisClient(server.url);
  try {
    await client.connect();
    await run(client, server.url);
  } finally {
    client.close();
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test("property: paid bursts bound Redis metadata work per organization and preserve exact holds across retries", async () => {
  await withRedis(async (client, url) => {
    await forEachSeed(8, async (random, seed) => {
      const keyPrefix = `burst-${seed}`;
      const guard = createRedisQuotaGuard(url, { keyPrefix });
      try {
        const hydrate = (org: string) => guard.syncBalance(balance(org));
        const orgs = ["cold", "hot", "free"];
        await Promise.all(orgs.map(hydrate));
        const items = random.times(32, 256, (i): SettlementItem => ({
          organizationId: orgs[i % 3]!,
          requestId: `req-${i}`,
          modelId: "model",
          operation: "chat",
          status: "SETTLED",
          customerCurrency: "USD",
          customerCostAtoms:
            i % 3 === 2 || (i >= 3 && random.chance(0.25)) ? 0n : BigInt(random.int(1, 100)),
        }));
        const reservations = await Promise.all(
          items.map(({ organizationId, requestId }) =>
            guard.reserve({ organizationId, requestId, maxEstAtoms: 100n }),
          ),
        );
        expect(reservations.every((r) => r.status === "OK")).toBe(true);
        await client.send("DEL", [`${keyPrefix}:quota:org:cold`, `${keyPrefix}:holds:active_orgs`]);
        const before = await metadataCommands(client);
        const journal = guard.settlementJournal!;
        await journal.record(items, Date.now() + 30_000);
        const calls = (await metadataCommands(client)).registrations - before.registrations;
        const active = (await guard.listActiveHoldOrgs()).sort();
        expect(active).toEqual(["cold", "hot"]);
        await journal.record(random.shuffle(items), Date.now() + 60_000);
        await hydrate("cold");
        for (const org of orgs) {
          const paid = items.filter(
            (item) => item.organizationId === org && item.customerCostAtoms > 0n,
          );
          expect(await guard.inspectOrgState(org)).toMatchObject({
            reservedAtoms: paid.reduce((sum, item) => sum + item.customerCostAtoms, 0n),
            holdsCount: paid.length,
            inflight: 0,
          });
        }
        expect(calls).toBeLessThanOrEqual(2 * active.length);
      } finally {
        await guard.close();
      }
    });
  });
});

const organizationId = "00000000-0000-7000-8000-000000000001";

function charge(customerCostAtoms: bigint, index: number): SettlementItem {
  return {
    organizationId,
    modelId: "00000000-0000-7000-8000-000000000002",
    requestId: "00000000-0000-7000-9000-" + String(index).padStart(12, "0"),
    operation: "chat",
    status: "SETTLED",
    customerCurrency: "USD",
    customerCostAtoms,
  };
}

async function expectPending(guard: QuotaGuard, items: readonly SettlementItem[]) {
  const saved = new Map<string, bigint>();
  for await (const page of guard.settlementJournal!.scan())
    for (const { item } of page) saved.set(item.requestId, item.customerCostAtoms);
  expect(saved).toEqual(new Map(items.map((item) => [item.requestId, item.customerCostAtoms])));
}
test.each(["record", "finalizeHolds"] as const)(
  "property: %s avoids redundant Redis deletes for paid, missing and replayed holds",
  async (mode) => {
    await withRedis(async (client, url) => {
      await forEachSeed(8, async (random, seed) => {
        const guard = createRedisQuotaGuard(url, { keyPrefix: `final-${seed}` });
        try {
          await guard.syncBalance(balance(organizationId));
          const paid = BigInt(random.int(1, 99));
          const costs = seed === 1 ? [paid] : seed === 2 ? [0n] : [paid, 0n, 111n];
          const items = [...costs, 37n].map(charge);
          for (const { requestId } of items)
            expect(
              (await guard.reserve({ organizationId, requestId, maxEstAtoms: 100n })).status,
            ).toBe("OK");
          const journal = guard.settlementJournal!;
          const due = Date.now() + 30_000;
          if (mode === "finalizeHolds") {
            const written = await journal.writeStreams(
              items.map((item) => ({ item, final: true })),
              due,
            );
            expect(written).toEqual(items.map(() => true));
          }
          expect(await guard.releaseHold(organizationId, items.at(-1)!.requestId)).toBe(true);
          const before = await metadataCommands(client);
          expect(before.deletes).toBeGreaterThan(0);
          await journal[mode]!(random.shuffle(items), due);
          const first = await metadataCommands(client);
          const retained = costs.filter((cost) => cost > 0n);
          expect(first.deletes - before.deletes).toBeLessThanOrEqual(
            costs.length - retained.length,
          );
          await journal[mode]!(random.shuffle(items), due + 30_000);
          expect((await metadataCommands(client)).deletes).toBe(first.deletes);
          expect(await guard.inspectOrgState(organizationId)).toMatchObject({
            reservedAtoms: retained.reduce((sum, cost) => sum + cost, 0n),
            holdsCount: retained.length,
            inflight: 0,
          });
          await expectPending(guard, items);
          for (const [i, item] of items.entries())
            expect(await guard.releaseHold(organizationId, item.requestId)).toBe(
              i < costs.length && costs[i]! > 0n,
            );
        } finally {
          await guard.close();
        }
      });
    });
  },
);

test.each(["expiry", "active", "delete", "renewal", "replace", "counter", "modelCounter"] as const)(
  "property: a failed %s update must leave exactly the neighboring reservation after retry",
  async (fault) => {
    await withRedis(async (client, url) => {
      for (const cost of fault === "renewal" ? [99n, 1n, 100n, 111n] : [99n, 0n, 1n, 100n, 111n]) {
        const keyPrefix = "retry-" + fault + "-" + cost;
        const guard = createRedisQuotaGuard(url, { keyPrefix });
        const apiKeyId = "00000000-0000-7000-8000-000000000003";
        const memberUserId = "00000000-0000-7000-8000-000000000004";
        const windowKey = "LIFETIME";
        const item = { ...charge(cost, 1), apiKeyId, memberUserId, spendWindowKey: windowKey };
        const first = item.requestId;
        const neighbor = charge(137n, 2).requestId;
        const marker = charge(23n, 3);
        try {
          const limit = 500n;
          const keySpend = {
            organizationId,
            apiKeyId,
            windowKey,
            currency: "USD" as const,
            spentAtoms: 0n,
            spendVersion: 1n,
          };
          const memberAllocation = {
            organizationId,
            userId: memberUserId,
            currency: "USD" as const,
            allocatedAtoms: limit,
            spentAtoms: 0n,
            allocationVersion: 1n,
            expiresAtMs: Date.now() + 60_000,
            revoked: false,
          };
          await guard.syncBalance(balance(organizationId));
          await guard.hydrateKey(keySpend, windowKey);
          await guard.syncMemberAllocation(memberAllocation);
          const reserve = (requestId: string, maxEstAtoms: bigint) =>
            guard.reserve({
              organizationId,
              requestId,
              apiKeyId,
              memberUserId,
              keyMaxConcurrency: 2,
              modelId: item.modelId,
              orgModelMaxConcurrency: requestId === first ? 1 : null,
              spendLimitWindow: windowKey,
              spendLimitAtoms: limit,
              maxEstAtoms,
            });
          const checkReserved = async (expected: bigint) => {
            expect(
              [
                (await guard.inspectKeySpend(apiKeyId, windowKey))?.reservedAtoms,
                (await guard.inspectMemberAllocation(organizationId, memberUserId))?.reservedAtoms,
              ],
              String(cost),
            ).toEqual([expected, expected]);
          };
          for (const [id, value] of [
            [first, 100n],
            [neighbor, 137n],
          ] as const)
            expect((await reserve(id, value)).status).toBe("OK");
          const last = fault === "active" && cost === 0n;
          if (last) expect(await guard.releaseHold(organizationId, neighbor)).toBe(true);
          await checkReserved(last ? 100n : 237n);
          const journal = guard.settlementJournal!;
          if (fault === "renewal") await journal.record([item], Date.now() + 30_000);
          const key =
            keyPrefix +
            (fault === "active"
              ? ":holds:active_orgs"
              : fault === "counter"
                ? ":conc:key:" + apiKeyId
                : ":holds:exp:" + organizationId);
          const permission = (
            { delete: "hdel", replace: "hset", modelCounter: "del" } as Partial<
              Record<typeof fault, string>
            >
          )[fault];
          const batch = fault === "replace" ? [item] : [item, marker];
          const due = Date.now() + 60_000;
          if (fault === "replace")
            expect(
              await journal.writeStreams(
                batch.map((item) => ({ item, final: true })),
                due,
              ),
            ).toEqual([true]);
          if (permission) await client.send("ACL", ["SETUSER", "default", "-" + permission]);
          else {
            await client.send("RENAME", [key, key + ":saved"]);
            await client.send("SET", [key, "invalid"]);
          }
          try {
            await expect(
              fault === "replace" ? journal.finalizeHolds!(batch, due) : journal.record(batch, due),
            ).rejects.toThrow(QuotaUnavailableError);
          } finally {
            if (permission) await client.send("ACL", ["SETUSER", "default", "+" + permission]);
            else await client.send("RENAME", [key + ":saved", key]);
          }
          await expectPending(guard, batch);
          await guard.syncSettleBatch([
            {
              organizationId,
              requestId: first,
              orgBalance: {
                ...balance(organizationId),
                balanceVersion: 2n,
                cashAtoms: 100_000n - cost,
                exactAvailAtoms: 100_000n - cost,
              },
              keySpend: { ...keySpend, spentAtoms: cost, spendVersion: 2n },
              keySpendWindow: windowKey,
              memberAllocation: { ...memberAllocation, spentAtoms: cost, allocationVersion: 2n },
              actualCostAtoms: cost,
            },
          ]);
          expect(await guard.inspectOrgState(organizationId), String(cost)).toMatchObject({
            reservedAtoms: last ? 0n : 137n,
            holdsCount: last ? 0 : 1,
            inflight: last ? 0 : 1,
          });
          if (!last) {
            await checkReserved(137n);
            const second = charge(1n, 5).requestId;
            expect((await reserve(second, 1n)).status).toBe("OK");
            expect(await reserve(charge(1n, 6).requestId, 1n)).toMatchObject({
              status: "REJECT",
              reason: "KEY_CONCURRENCY_LIMIT",
            });
            expect(await guard.releaseHold(organizationId, second)).toBe(true);
            expect(await guard.releaseHold(organizationId, neighbor)).toBe(true);
          }
          expect(await guard.inspectOrgState(organizationId)).toMatchObject({
            reservedAtoms: 0n,
            holdsCount: 0,
            inflight: 0,
          });
          await checkReserved(0n);
          const next = charge(limit - cost, 4).requestId;
          expect((await reserve(next, limit - cost)).status).toBe("OK");
          expect(await guard.releaseHold(organizationId, next)).toBe(true);
        } finally {
          await guard.close();
        }
      }
    });
  },
);

test("property: each group of up to 256 pending receipts needs one Redis write and recovers every charge", async () => {
  await withRedis(async (client, url) => {
    for (const size of [0, 1, 2, 255, 256, 257, 512, 513]) {
      const guard = createRedisQuotaGuard(url, { keyPrefix: "write-" + size });
      try {
        const items = Array.from({ length: size }, (_, i) => charge(BigInt(i + 1), i));
        const journal = guard.settlementJournal!;
        const before = await metadataCommands(client);
        await journal.record(items, Date.now() + 30_000);
        expect(
          (await metadataCommands(client)).writes - before.writes,
          String(size),
        ).toBeLessThanOrEqual(Math.ceil(size / 256));
        await expectPending(guard, items);
      } finally {
        await guard.close();
      }
    }
  });
});

test("property: checkpoint bursts batch Redis reads and writes and preserve writer order through a final record", async () => {
  await withRedis(async (client, url) => {
    for (const size of [1, 2, 255, 499, 500, 501, 1024]) {
      const guard = createRedisQuotaGuard(url, {
        keyPrefix: "streams-" + size,
        defaultGwId: "gateway",
      });
      try {
        await guard.syncBalance(balance(organizationId));
        const items = Array.from({ length: size }, (_, i) => charge(BigInt(i + 1), i));
        const reserved = await Promise.all(
          items.map(({ requestId }) =>
            guard.reserve({ organizationId, requestId, maxEstAtoms: 10n }),
          ),
        );
        expect(reserved.every((r) => r.status === "OK")).toBe(true);
        const first = items[0]!;
        const final = { ...first, customerCostAtoms: 37n };
        const journal = guard.settlementJournal!;
        const due = Date.now() + 30_000;
        const before = await metadataCommands(client);
        const flags = await journal.writeStreams(
          [
            ...items.map((item) => ({ item, final: false })),
            { item: { ...first, id: charge(1n, size + 1).requestId }, final: true },
            { item: final, final: true },
            { item: first, final: false },
          ],
          due,
        );
        expect(flags).toEqual([...items.map(() => true), false, true, false]);
        const after = await metadataCommands(client);
        await expectPending(guard, [final, ...items.slice(1)]);
        expect(await journal.writeStreams([{ item: first, final: false }], due)).toEqual([false]);
        expect(after.reads - before.reads, String(size)).toBeLessThanOrEqual(
          2 * Math.ceil((size + 3) / 1000),
        );
        expect(after.writes - before.writes, String(size)).toBeLessThanOrEqual(
          2 * Math.ceil((size + 1) / 500),
        );
        expect(after.renewals - before.renewals, String(size)).toBeLessThanOrEqual(
          Math.ceil((size + 1) / 500),
        );
      } finally {
        await guard.close();
      }
    }
  });
});

test("property: interleaved checkpoint reads match each hold and reject a missing or finalized writer", async () => {
  await withRedis(async (client, url) => {
    await forEachSeed(6, async (random, seed) => {
      const guard = createRedisQuotaGuard(url, {
        keyPrefix: "interleaved-" + seed,
        defaultGwId: "gw",
      });
      try {
        const orgs = Array.from(
          { length: random.int(2, 5) },
          (_, i) => charge(1n, 100 + i).requestId,
        );
        for (const org of orgs) await guard.syncBalance(balance(org));
        const items = Array.from({ length: orgs.length * 6 }, (_, i) => ({
          ...charge(BigInt(i + 1), i),
          organizationId: orgs[i % orgs.length]!,
        }));
        const missing = new Set(random.shuffle(items).slice(0, 3));
        const active = items.filter((item) => !missing.has(item));
        for (const { organizationId, requestId, customerCostAtoms } of active)
          expect(
            (await guard.reserve({ organizationId, requestId, maxEstAtoms: customerCostAtoms }))
              .status,
          ).toBe("OK");
        const journal = guard.settlementJournal!;
        const due = Date.now() + 30_000;
        const sealed = new Set(random.shuffle(active).slice(0, 4));
        const finals = [...sealed].map((item) => ({ ...item, customerCostAtoms: 88n }));
        expect(
          await journal.writeStreams(
            finals.map((item) => ({ item, final: true })),
            due,
          ),
        ).toEqual(finals.map(() => true));
        const order = random.shuffle(items);
        const before = await metadataCommands(client);
        const flags = await journal.writeStreams(
          order.map((item) => ({ item, final: false })),
          due,
        );
        const after = await metadataCommands(client);
        expect(flags).toEqual(order.map((item) => !missing.has(item) && !sealed.has(item)));
        await expectPending(guard, [...finals, ...active.filter((item) => !sealed.has(item))]);
        expect(after.reads - before.reads).toBeLessThanOrEqual(1 + orgs.length);
        const remaining = random.shuffle(active);
        while (remaining.length) {
          const { organizationId, requestId } = remaining.pop()!;
          expect(await guard.releaseHold(organizationId, requestId)).toBe(true);
          const expected = remaining
            .filter((item) => item.organizationId === organizationId)
            .reduce((sum, item) => sum + item.customerCostAtoms, 0n);
          expect((await guard.inspectOrgState(organizationId))?.reservedAtoms).toBe(expected);
        }
      } finally {
        await guard.close();
      }
    });
  });
});

test.each([true, false])(
  "property: a cold script must not reorder one-atom holds and releases across mixed flushes (release first=%p)",
  async (releaseFirst) => {
    await withRedis(async (client, url) => {
      const guard = createRedisQuotaGuard(url, { keyPrefix: "cold-order" });
      try {
        for (const [idx, cold] of ["none", "reserve", "sync", "both"].entries()) {
          const org = charge(1n, idx + 1).requestId;
          const snap = { ...balance(org), cashAtoms: 1n, exactAvailAtoms: 1n };
          await guard.syncBalance(snap);
          const reserve = (requestId: string) =>
            guard.reserve({ organizationId: org, requestId, maxEstAtoms: 1n });
          const sync = () =>
            guard.syncSettleBatch([
              {
                organizationId: org,
                requestId: "held" + idx,
                orgBalance: { ...snap, balanceVersion: 2n },
              },
            ]);
          expect((await reserve("held" + idx)).status).toBe("OK");
          await client.send("SCRIPT", ["FLUSH"]);
          if (cold === "none" || cold === "sync")
            await client.send("SCRIPT", ["LOAD", BILLING_LUA_SCRIPTS.RESERVE_BATCH.source]);
          if (cold === "none" || cold === "reserve")
            await client.send("SCRIPT", ["LOAD", BILLING_LUA_SCRIPTS.SYNC_SETTLE.source]);
          const before = releaseFirst ? sync() : undefined;
          const admission = reserve("next" + idx);
          const release = before ?? sync();
          const next = reserve("after" + idx);
          const trailing = guard.syncSettleBatch([
            {
              organizationId: org,
              requestId: "missing" + idx,
              orgBalance: { ...snap, balanceVersion: 3n },
            },
          ]);
          await guard.settlementJournal!.forget(["unrelated"]);
          const [result, released, tail] = await Promise.all([admission, release, next, trailing]);
          expect(released[0]?.released).toBe(true);
          expect(result.status, "cold=" + cold).toBe(releaseFirst ? "OK" : "REJECT");
          expect(tail.status, "cold=" + cold).toBe(releaseFirst ? "REJECT" : "OK");
          expect((await guard.inspectOrgState(org))?.reservedAtoms).toBe(1n);
        }
      } finally {
        await guard.close();
      }
    });
  },
);
