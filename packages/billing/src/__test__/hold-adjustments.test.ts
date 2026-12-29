import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { computeSpendWindowKey, createMemoryQuotaGuard, createRedisQuotaGuard } from "../index.ts";
import { makeKeySnap, makeOrgSnap, startTestRedis, type TestRedis } from "./redis-fixture.ts";

let redis: TestRedis | null = null;
let redisUrl = "";
let ids = 0;

const nextOrgId = () => `00000000-0000-7000-8000-${String(++ids).padStart(12, "0")}`;
const nextKeyId = (id: number) => `00000000-0000-7000-9000-${String(id).padStart(12, "0")}`;

beforeAll(async () => {
  redis = await startTestRedis();
  redisUrl = redis.url;
});

afterAll(async () => {
  await redis?.stop();
});

describe("adjusting a hold", () => {
  test.each(["redis", "memory"])(
    "shrinkHold on %s returns funds to the organization, key and member exactly once",
    async (kind) => {
      const qg =
        kind === "redis"
          ? createRedisQuotaGuard(redisUrl, { keyPrefix: "shrink" })
          : createMemoryQuotaGuard();
      try {
        const orgId = nextOrgId();
        const apiKeyId = nextKeyId(901);
        const memberUserId = nextKeyId(902);
        const windowKey = computeSpendWindowKey("DAILY", Date.now());
        await qg.syncBalance(makeOrgSnap(orgId, 1_000n, 1n));
        await qg.hydrateKey(makeKeySnap(apiKeyId, windowKey, 0n, 1n), "DAILY");
        await qg.syncMemberAllocation({
          organizationId: orgId,
          userId: memberUserId,
          currency: "USD",
          allocatedAtoms: 1_000n,
          spentAtoms: 0n,
          allocationVersion: 1n,
          expiresAtMs: 0,
          revoked: false,
        });
        const reserve = (requestId: string, maxEstAtoms: bigint) =>
          qg.reserve({
            organizationId: orgId,
            requestId,
            maxEstAtoms,
            apiKeyId,
            memberUserId,
            spendLimitAtoms: 1_000n,
            spendLimitWindow: "DAILY",
          });
        const reserved = async () => [
          (await qg.inspectOrgState(orgId))?.reservedAtoms,
          (await qg.inspectKeySpend(apiKeyId, windowKey))?.reservedAtoms,
          (await qg.inspectMemberAllocation(orgId, memberUserId))?.reservedAtoms,
        ];
        expect((await reserve("other", 100n)).status).toBe("OK");
        expect((await reserve("big", 800n)).status).toBe("OK");
        expect((await reserve("next", 300n)).status).toBe("REJECT");

        const kept = { holdAtoms: 500n, overdraftAtoms: 0n };
        expect(await qg.shrinkHold(orgId, "big", 500n)).toEqual(kept);
        expect(await reserved()).toEqual([600n, 600n, 600n]);
        expect(await qg.shrinkHold(orgId, "big", 500n)).toEqual(kept);
        expect(await qg.shrinkHold(orgId, "big", 700n)).toEqual(kept);
        expect(await reserved()).toEqual([600n, 600n, 600n]);
        expect((await reserve("next", 300n)).status).toBe("OK");

        expect(await qg.releaseHold(orgId, "big")).toBe(true);
        expect(await qg.shrinkHold(orgId, "big", 0n)).toBeNull();
        expect(await reserved()).toEqual([400n, 400n, 400n]);
      } finally {
        await qg.close();
      }
    },
  );

  test.each(["redis", "memory"])(
    "an expected cache saving on %s stays within the overdraft limit and counts against the key",
    async (kind) => {
      const qg =
        kind === "redis"
          ? createRedisQuotaGuard(redisUrl, { keyPrefix: "gap" })
          : createMemoryQuotaGuard();
      try {
        const orgId = nextOrgId();
        const apiKeyId = nextKeyId(911);
        const windowKey = computeSpendWindowKey("DAILY", Date.now());
        await qg.syncBalance(makeOrgSnap(orgId, 1_000n, 1n));
        await qg.hydrateKey(makeKeySnap(apiKeyId, windowKey, 0n, 1n), "DAILY");
        const reserve = (requestId: string, spendLimitAtoms = 10_000n) =>
          qg.reserve({
            organizationId: orgId,
            requestId,
            maxEstAtoms: 400n,
            overdraft: { gapAtoms: 300n, limitAtoms: 500n },
            apiKeyId,
            spendLimitAtoms,
            spendLimitWindow: "DAILY",
          });
        const funds = async () => {
          const org = (await qg.inspectOrgState(orgId))!;
          const key = (await qg.inspectKeySpend(apiKeyId, windowKey))!;
          return [org.reservedAtoms, org.overdraftAtoms, key.reservedAtoms];
        };
        const lease = async (requestId: string) => {
          const result = await reserve(requestId);
          return result.status === "OK"
            ? [result.lease.holdAtoms, result.lease.overdraftAtoms]
            : result.status;
        };

        expect(await reserve("limited", 399n)).toMatchObject({
          reason: "KEY_SPEND_LIMIT_EXCEEDED",
        });
        expect(await lease("first")).toEqual([100n, 300n]);
        expect(await lease("second")).toEqual([400n, 0n]);
        expect(await funds()).toEqual([500n, 300n, 800n]);

        expect(await qg.topUpHold(orgId, "first", 20n)).toEqual({
          status: "OK",
          newHoldAtoms: 120n,
        });
        expect(await qg.shrinkHold(orgId, "first", 200n)).toEqual({
          holdAtoms: 120n,
          overdraftAtoms: 80n,
        });
        expect(await funds()).toEqual([520n, 80n, 600n]);
        expect(await qg.shrinkHold(orgId, "first", 50n)).toEqual({
          holdAtoms: 50n,
          overdraftAtoms: 0n,
        });
        expect(await funds()).toEqual([450n, 0n, 450n]);

        expect(await lease("third")).toEqual([100n, 300n]);
        for (const requestId of ["first", "second", "third"])
          expect(await qg.releaseHold(orgId, requestId)).toBe(true);
        expect(await funds()).toEqual([0n, 0n, 0n]);
      } finally {
        await qg.close();
      }
    },
  );

  test.each(["redis", "memory"])(
    "symptom: %s rejects topUpHold and shrinkHold on non-inflight kept holds and honors recheck until clean hydration",
    async (kind) => {
      const qg =
        kind === "redis"
          ? createRedisQuotaGuard(redisUrl, { keyPrefix: "parity" })
          : createMemoryQuotaGuard();
      try {
        const orgId = nextOrgId();
        await qg.syncBalance(makeOrgSnap(orgId, 1_000n, 1n));
        expect(
          (await qg.reserve({ organizationId: orgId, requestId: "kept-1", maxEstAtoms: 200n }))
            .status,
        ).toBe("OK");
        expect(
          await qg.keepHold({
            organizationId: orgId,
            requestId: "kept-1",
            holdAtoms: 150n,
            actualTokens: 10n,
            ttlMs: 60_000,
          }),
        ).toBe(true);

        expect(await qg.topUpHold(orgId, "kept-1", 50n)).toEqual({
          status: "REJECT",
          reason: "HOLD_NOT_FOUND",
        });
        expect(await qg.shrinkHold(orgId, "kept-1", 50n)).toBeNull();
        expect((await qg.inspectOrgState(orgId))?.reservedAtoms).toBe(150n);

        const pendingOrgId = nextOrgId();
        await qg.syncBalance({ ...makeOrgSnap(pendingOrgId, 1_000n, 1n), hasPendingCharges: true });
        expect(
          (
            await qg.reserve({
              organizationId: pendingOrgId,
              requestId: "pend-1",
              maxEstAtoms: 100n,
            })
          ).status,
        ).toBe("CACHE_MISS");

        await qg.syncBalance({
          ...makeOrgSnap(pendingOrgId, 1_000n, 1n),
          hasPendingCharges: false,
        });
        expect(
          (
            await qg.reserve({
              organizationId: pendingOrgId,
              requestId: "pend-2",
              maxEstAtoms: 100n,
            })
          ).status,
        ).toBe("OK");

        const settleColdOrgId = nextOrgId();
        await qg.syncSettleBatch([
          {
            organizationId: settleColdOrgId,
            requestId: "cold-1",
            orgBalance: makeOrgSnap(settleColdOrgId, 900n, 2n),
          },
        ]);
        expect(
          (
            await qg.reserve({
              organizationId: settleColdOrgId,
              requestId: "cold-2",
              maxEstAtoms: 50n,
            })
          ).status,
        ).toBe("CACHE_MISS");
        await qg.syncBalance(makeOrgSnap(settleColdOrgId, 900n, 2n));
        expect(
          (
            await qg.reserve({
              organizationId: settleColdOrgId,
              requestId: "cold-3",
              maxEstAtoms: 50n,
            })
          ).status,
        ).toBe("OK");
      } finally {
        await qg.close();
      }
    },
  );
});
