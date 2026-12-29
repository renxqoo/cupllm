import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { forEachSeed } from "../../../../tests/support/random.ts";
import { createMemoryQuotaGuard } from "../quota-memory.ts";
import { createRedisQuotaGuard } from "../quota-redis.ts";
import type { QuotaGuard, SettlementItem } from "../types.ts";
import { makeKeySnap, makeOrgSnap, startTestRedis, type TestRedis } from "./redis-fixture.ts";

let redis: TestRedis | null = null;
let orgSeq = 0;
const nextId = (prefix: string) => `${prefix}-${++orgSeq}`;

beforeAll(async () => {
  redis = await startTestRedis();
});

afterAll(async () => {
  await redis?.stop();
});

describe("Billing final-hold conservation under isolated quota-hash loss properties", () => {
  test("property: RECORD_FINAL_BATCH preserves exact reserved atoms across isolated org/key/member hash loss and prevents double-spend (24 seeds)", async () => {
    const prefix = `finprop-${Date.now()}`;
    const qg = createRedisQuotaGuard(redis!.url, { keyPrefix: prefix });
    const journal = qg.settlementJournal!;
    const raw = redis!.client;
    try {
      await forEachSeed(24, async (random, seed) => {
        const orgId = nextId(`org-${seed}`);
        const apiKeyId = nextId(`key-${seed}`);
        const memberUserId = nextId(`mem-${seed}`);
        const modelId = "model-a";
        const avail = BigInt(random.int(500, 2_000));
        const keyLimit = BigInt(random.int(500, 2_000));
        const memberLimit = BigInt(random.int(500, 2_000));
        const initialHold = BigInt(random.int(50, 400));
        const actualCost = random.pick([
          0n,
          BigInt(random.int(1, 50)),
          initialHold,
          BigInt(random.int(401, 490)),
        ]);
        const estTokens = BigInt(random.int(100, 300));
        const actualTokens = BigInt(random.int(20, 400));
        const req1 = nextId(`r1-${seed}`);
        const nowMs = Date.now();

        await qg.syncBalance(makeOrgSnap(orgId, avail, 1n));
        await qg.hydrateKey(
          { ...makeKeySnap(apiKeyId, "LIFETIME", 0n, 1n), organizationId: orgId },
          "LIFETIME",
        );
        await qg.syncMemberAllocation({
          organizationId: orgId,
          userId: memberUserId,
          currency: "USD",
          allocatedAtoms: memberLimit,
          spentAtoms: 0n,
          allocationVersion: 1n,
          expiresAtMs: nowMs + 600_000,
          revoked: false,
        });

        const reserved = await qg.reserve({
          organizationId: orgId,
          requestId: req1,
          apiKeyId,
          memberUserId,
          modelId,
          maxEstAtoms: initialHold,
          spendLimitAtoms: keyLimit,
          spendLimitWindow: "LIFETIME",
          orgMaxConcurrency: 1,
          keyMaxConcurrency: 1,
          tpmLimit: 10_000n,
          estTokens,
        });
        expect(reserved.status).toBe("OK");

        const dropOrg = random.chance(0.8);
        const dropKey = random.chance(0.7);
        const dropMember = random.chance(0.7);
        if (dropOrg) await raw.send("DEL", [`${prefix}:quota:org:${orgId}`]);
        if (dropKey) await raw.send("DEL", [`${prefix}:quota:key:${apiKeyId}:LIFETIME`]);
        if (dropMember) await raw.send("DEL", [`${prefix}:quota:member:${orgId}:${memberUserId}`]);

        const item: SettlementItem = {
          requestId: req1,
          organizationId: orgId,
          apiKeyId,
          memberUserId,
          spendWindowKey: "LIFETIME",
          modelId,
          operation: "chat",
          status: "SETTLED",
          inputTokens: actualTokens,
          outputTokens: 0n,
          customerCurrency: "USD",
          customerCostAtoms: actualCost,
          supplierCurrency: "USD",
          supplierCostAtoms: 0n,
          supplierCostUsdAtoms: 0n,
          subsidyAtoms: 0n,
        };
        await journal.record([item], nowMs + 30_000);

        if (dropOrg) await qg.syncBalance(makeOrgSnap(orgId, avail, 1n));
        if (dropKey) {
          await qg.hydrateKey(
            { ...makeKeySnap(apiKeyId, "LIFETIME", 0n, 1n), organizationId: orgId },
            "LIFETIME",
          );
        }
        if (dropMember) {
          await qg.syncMemberAllocation({
            organizationId: orgId,
            userId: memberUserId,
            currency: "USD",
            allocatedAtoms: memberLimit,
            spentAtoms: 0n,
            allocationVersion: 1n,
            expiresAtMs: nowMs + 600_000,
            revoked: false,
          });
        }

        const orgState = await qg.inspectOrgState(orgId);
        expect(orgState?.reservedAtoms).toBe(actualCost);
        expect(orgState?.inflight).toBe(0);
        expect(orgState?.holdsCount).toBe(actualCost > 0n ? 1 : 0);
        expect((await qg.inspectKeySpend(apiKeyId, "LIFETIME"))?.reservedAtoms).toBe(actualCost);
        expect((await qg.inspectMemberAllocation(orgId, memberUserId))?.reservedAtoms).toBe(
          actualCost,
        );

        const minCap = [avail, keyLimit, memberLimit].reduce((a, b) => (a < b ? a : b));
        const spare = minCap - actualCost;
        if (spare > 0n) {
          const over = await qg.reserve({
            organizationId: orgId,
            requestId: nextId(`over-${seed}`),
            apiKeyId,
            memberUserId,
            modelId,
            maxEstAtoms: spare + 1n,
            spendLimitAtoms: keyLimit,
            spendLimitWindow: "LIFETIME",
            orgMaxConcurrency: 1,
            keyMaxConcurrency: 1,
          });
          expect(over.status).toBe("REJECT");

          const exactReq = nextId(`fit-${seed}`);
          const fit = await qg.reserve({
            organizationId: orgId,
            requestId: exactReq,
            apiKeyId,
            memberUserId,
            modelId,
            maxEstAtoms: spare,
            spendLimitAtoms: keyLimit,
            spendLimitWindow: "LIFETIME",
            orgMaxConcurrency: 1,
            keyMaxConcurrency: 1,
          });
          expect(fit.status).toBe("OK");
          expect(await qg.releaseHold(orgId, exactReq)).toBe(true);
        }

        const [settled] = await qg.syncSettleBatch([
          {
            organizationId: orgId,
            requestId: req1,
            orgBalance: makeOrgSnap(orgId, avail - actualCost, 2n),
            keySpend: makeKeySnap(apiKeyId, "LIFETIME", actualCost, 2n),
            keySpendWindow: "LIFETIME",
            memberAllocation: {
              organizationId: orgId,
              userId: memberUserId,
              currency: "USD",
              allocatedAtoms: memberLimit,
              spentAtoms: actualCost,
              allocationVersion: 2n,
              expiresAtMs: nowMs + 600_000,
              revoked: false,
            },
            actualCostAtoms: actualCost,
            actualTokens,
          },
        ]);
        expect(settled?.released).toBe(actualCost > 0n);
        expect(await qg.inspectOrgState(orgId)).toMatchObject({
          reservedAtoms: 0n,
          inflight: 0,
          holdsCount: 0,
        });
        expect((await qg.inspectKeySpend(apiKeyId, "LIFETIME"))?.reservedAtoms).toBe(0n);
        expect((await qg.inspectMemberAllocation(orgId, memberUserId))?.reservedAtoms).toBe(0n);
        await journal.forget([req1]);
      });
    } finally {
      await qg.close();
    }
  });

  test("property: KEEP_HOLD preserves positive reserved holds across unhydrated org/key/member in both Redis and memory", async () => {
    const prefix = `keepprop-${Date.now()}`;
    const redisQg = createRedisQuotaGuard(redis!.url, { keyPrefix: prefix });
    const memQg = createMemoryQuotaGuard();
    const guards: readonly [string, QuotaGuard][] = [
      ["redis", redisQg],
      ["memory", memQg],
    ];
    try {
      await forEachSeed(16, async (random, seed) => {
        const avail = BigInt(random.int(400, 1_500));
        const kept = BigInt(random.int(1, 350));
        const nowMs = Date.now();

        for (const [kind, qg] of guards) {
          const orgId = nextId(`${kind}-korg-${seed}`);
          const apiKeyId = nextId(`${kind}-kkey-${seed}`);
          const memberUserId = nextId(`${kind}-kmem-${seed}`);
          const reqId = nextId(`${kind}-kreq-${seed}`);

          expect(
            await qg.keepHold({
              organizationId: orgId,
              requestId: reqId,
              apiKeyId,
              spendWindowKey: "LIFETIME",
              memberUserId,
              holdAtoms: kept,
              actualTokens: 10n,
              ttlMs: 60_000,
            }),
          ).toBe(true);

          await qg.syncBalance(makeOrgSnap(orgId, avail, 1n));
          await qg.hydrateKey(
            { ...makeKeySnap(apiKeyId, "LIFETIME", 0n, 1n), organizationId: orgId },
            "LIFETIME",
          );
          await qg.syncMemberAllocation({
            organizationId: orgId,
            userId: memberUserId,
            currency: "USD",
            allocatedAtoms: avail,
            spentAtoms: 0n,
            allocationVersion: 1n,
            expiresAtMs: nowMs + 600_000,
            revoked: false,
          });

          expect(await qg.inspectOrgState(orgId)).toMatchObject({
            reservedAtoms: kept,
            inflight: 0,
            holdsCount: 1,
          });
          expect((await qg.inspectKeySpend(apiKeyId, "LIFETIME"))?.reservedAtoms).toBe(kept);
          expect((await qg.inspectMemberAllocation(orgId, memberUserId))?.reservedAtoms).toBe(kept);

          const over = await qg.reserve({
            organizationId: orgId,
            requestId: nextId(`${kind}-over-${seed}`),
            apiKeyId,
            memberUserId,
            maxEstAtoms: avail - kept + 1n,
            spendLimitAtoms: avail,
            spendLimitWindow: "LIFETIME",
          });
          expect(over.status).toBe("REJECT");

          const [settled] = await qg.syncSettleBatch([
            {
              organizationId: orgId,
              requestId: reqId,
              orgBalance: makeOrgSnap(orgId, avail - kept, 2n),
              keySpend: makeKeySnap(apiKeyId, "LIFETIME", kept, 2n),
              keySpendWindow: "LIFETIME",
              memberAllocation: {
                organizationId: orgId,
                userId: memberUserId,
                currency: "USD",
                allocatedAtoms: avail,
                spentAtoms: kept,
                allocationVersion: 2n,
                expiresAtMs: nowMs + 600_000,
                revoked: false,
              },
              actualCostAtoms: kept,
              actualTokens: 10n,
            },
          ]);
          expect(settled?.released).toBe(true);
          expect(await qg.inspectOrgState(orgId)).toMatchObject({
            reservedAtoms: 0n,
            inflight: 0,
            holdsCount: 0,
          });
        }
      });
    } finally {
      await redisQg.close();
      await memQg.close();
    }
  });
});
