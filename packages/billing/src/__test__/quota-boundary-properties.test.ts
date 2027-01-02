import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { forEachSeed } from "../../../../tests/support/random.ts";
import { createRedisEdgeIpGuard } from "../edge-ip-guard.ts";
import { createMemoryQuotaGuard } from "../quota-memory.ts";
import { createRedisQuotaGuard } from "../quota-redis.ts";
import type { QuotaGuard } from "../types.ts";
import { makeKeySnap, makeOrgSnap, startTestRedis, type TestRedis } from "./redis-fixture.ts";

const MAX_SAFE_TPM_LIMIT = 150_119_987_579n;
const MAX_INT64_ATOMS = 9_223_372_036_854_775_807n;

let redis: TestRedis | null = null;
let seq = 0;
const nextId = (prefix: string) => `${prefix}-${++seq}`;

beforeAll(async () => {
  redis = await startTestRedis();
});

afterAll(async () => {
  await redis?.stop();
});

async function runOnBothBackends(
  label: string,
  fn: (qg: QuotaGuard, backend: "memory" | "redis") => Promise<void>,
): Promise<void> {
  const mem = createMemoryQuotaGuard();
  try {
    await fn(mem, "memory");
  } finally {
    await mem.close();
  }

  const red = createRedisQuotaGuard(redis!.url, { keyPrefix: `qb-${label}-${Date.now()}` });
  try {
    await fn(red, "redis");
  } finally {
    await red.close();
  }
}

describe("Billing quota and Lua boundary properties", () => {
  test.each([1n, 2n, 97n])(
    "property: cold recheck and warm admission agree across stores at version %s",
    async (version) => {
      await runOnBothBackends("recheck", async (qg) => {
        const coldOrg = nextId("cold");
        const warmOrg = nextId("warm");
        const req1 = nextId("r1");
        const req2 = nextId("r2");
        const nowMs = Date.now();

        const coldFlagged = await qg.syncBalance({
          ...makeOrgSnap(coldOrg, 10_000n, version),
          hydratedAsOfMs: nowMs,
          hasPendingCharges: true,
        });
        expect(coldFlagged).toBe(true);

        const blockedReserve = await qg.reserve({
          requestId: req1,
          organizationId: coldOrg,
          apiKeyId: "k1",
          modelId: "m1",
          maxEstAtoms: 100n,
          estTokens: 10n,
          ttlMs: 30_000,
          nowMs,
        });
        expect(blockedReserve.status).toBe("CACHE_MISS");

        const blockedZeroTopUp = await qg.topUpHold(coldOrg, req1, 0n, { nowMs });
        expect(blockedZeroTopUp).toEqual({ status: "REJECT", reason: "ORG_UNHYDRATED" });

        const clearedAtSameVersion = await qg.syncBalance({
          ...makeOrgSnap(coldOrg, 10_000n, version),
          hydratedAsOfMs: nowMs,
          hasPendingCharges: false,
        });
        expect(clearedAtSameVersion).toBe(true);

        const allowedAfterClear = await qg.reserve({
          requestId: req1,
          organizationId: coldOrg,
          apiKeyId: "k1",
          modelId: "m1",
          maxEstAtoms: 1_000n,
          estTokens: 10n,
          ttlMs: 30_000,
          nowMs,
        });
        expect(allowedAfterClear.status).toBe("OK");
        expect(await qg.topUpHold(coldOrg, req1, 0n, { nowMs })).toEqual({
          status: "OK",
          newHoldAtoms: 1_000n,
        });

        await qg.syncBalance(makeOrgSnap(warmOrg, 10_000n, version));
        expect(
          (
            await qg.reserve({
              requestId: req1,
              organizationId: warmOrg,
              apiKeyId: "k1",
              modelId: "m1",
              maxEstAtoms: 1_000n,
              estTokens: 10n,
              ttlMs: 30_000,
              nowMs,
            })
          ).status,
        ).toBe("OK");

        const warmPending = await qg.syncBalance({
          ...makeOrgSnap(warmOrg, 10_000n, version),
          hydratedAsOfMs: nowMs + 1_000,
          hasPendingCharges: true,
        });
        expect(warmPending).toBe(false);

        const concurrentWarm = await qg.reserve({
          requestId: req2,
          organizationId: warmOrg,
          apiKeyId: "k1",
          modelId: "m1",
          maxEstAtoms: 100n,
          estTokens: 10n,
          ttlMs: 30_000,
          nowMs,
        });
        expect(concurrentWarm.status).toBe("OK");
        expect(await qg.topUpHold(warmOrg, req1, 0n, { nowMs })).toEqual({
          status: "OK",
          newHoldAtoms: 1_000n,
        });
      });
    },
  );

  test.each([1n, 500n, 5000n])(
    "property: zero-delta top-up cannot bypass frozen or expired state on a %s atom hold",
    async (amount) => {
      await runOnBothBackends("topup-zero", async (qg) => {
        const orgId = nextId("org");
        const reqId = nextId("r");
        const nowMs = Date.now();

        await qg.syncBalance(makeOrgSnap(orgId, 5_000n, 1n));
        const reserved = await qg.reserve({
          requestId: reqId,
          organizationId: orgId,
          apiKeyId: "k1",
          modelId: "m1",
          maxEstAtoms: amount,
          estTokens: 10n,
          ttlMs: 30_000,
          nowMs,
        });
        expect(reserved.status).toBe("OK");

        await qg.syncBalance({ ...makeOrgSnap(orgId, 5_000n, 2n), frozenDebt: true });
        expect(await qg.topUpHold(orgId, reqId, 0n, { nowMs })).toEqual({
          status: "REJECT",
          reason: "FROZEN_DEBT",
        });

        await qg.syncBalance({
          ...makeOrgSnap(orgId, 5_000n, 3n),
          frozenDebt: false,
          nextExpiryMs: nowMs - 1,
        });
        expect(await qg.topUpHold(orgId, reqId, 0n, { nowMs })).toEqual({
          status: "REJECT",
          reason: "STALE_EXPIRY",
        });
      });
    },
  );

  test.each([1n, 100n, 10000n])(
    "property: settling unestimated tokens at the %s TPM limit blocks the next zero estimate",
    async (limit) => {
      await runOnBothBackends("zero-tpm", async (qg) => {
        const orgId = nextId("org");
        const keyId = nextId("key");
        const nowMs = Math.floor(Date.now() / 60_000) * 60_000 + 5_000;

        await qg.syncBalance(makeOrgSnap(orgId, 100_000n, 1n));
        await qg.hydrateKey(
          { ...makeKeySnap(keyId, "LIFETIME", 0n, 1n), organizationId: orgId },
          "LIFETIME",
        );

        const req1 = nextId("r1");
        const r1 = await qg.reserve({
          requestId: req1,
          organizationId: orgId,
          apiKeyId: keyId,
          modelId: "m1",
          maxEstAtoms: 100n,
          estTokens: 0n,
          ttlMs: 30_000,
          nowMs,
          tpmLimit: limit,
        });
        expect(r1.status).toBe("OK");

        const settled = await qg.syncSettleBatch([
          {
            organizationId: orgId,
            requestId: req1,
            orgBalance: makeOrgSnap(orgId, 99_900n, 2n),
            actualCostAtoms: 100n,
            actualTokens: limit,
          },
        ]);
        expect(settled[0]?.orgUpdated).toBe(true);

        const blockedZero = await qg.reserve({
          requestId: nextId("r2"),
          organizationId: orgId,
          apiKeyId: keyId,
          modelId: "m1",
          maxEstAtoms: 100n,
          estTokens: 0n,
          ttlMs: 30_000,
          nowMs: nowMs + 200,
          tpmLimit: limit,
        });
        expect(blockedZero).toMatchObject({ status: "REJECT", reason: "RATE_LIMIT_TPM" });
      });
    },
  );

  test.each([1n, 60n, 100n, 101n])(
    "property: replacing a %s atom request by zero restores the entire subsidy limit",
    async (amount) => {
      await runOnBothBackends("subsidy-zero", async (qg) => {
        const budgetKey = nextId("sub");
        const nowMs = Date.now();

        const first = await qg.applySubsidy({
          budgetKey,
          id: "req-1",
          amountAtoms: amount,
          mode: "UP_TO",
          maxPerRequestAtoms: 100n,
          maxPerHourAtoms: 100n,
          nowMs,
        });
        expect(first).toBe(amount > 100n ? 100n : amount);

        const zeroed = await qg.applySubsidy({
          budgetKey,
          id: "req-1",
          amountAtoms: 0n,
          mode: "UP_TO",
          maxPerRequestAtoms: 100n,
          maxPerHourAtoms: 100n,
          nowMs: nowMs + 1,
        });
        expect(zeroed).toBe(0n);

        const second = await qg.applySubsidy({
          budgetKey,
          id: "req-2",
          amountAtoms: 100n,
          mode: "UP_TO",
          maxPerRequestAtoms: 100n,
          maxPerHourAtoms: 100n,
          nowMs: nowMs + 2,
        });
        expect(second).toBe(100n);
      });
    },
  );

  test("property: subsidy probes and rejected replacements preserve the exact balance and original expiry", async () => {
    await runOnBothBackends("subsidy-expiry", async (qg) => {
      await forEachSeed(16, async (random) => {
        const budgetKey = nextId("budget");
        const start = Date.now();
        const cap = BigInt(random.int(100, 1_000_000));
        const first = BigInt(random.int(1, Number(cap) - 2));
        const second = BigInt(random.int(1, Number(cap - first) - 1));
        const grant = (
          id: string,
          amountAtoms: bigint,
          elapsed: number,
          mode: "UP_TO" | "CHECK" | "ALL_OR_NOTHING",
        ) =>
          qg.applySubsidy({
            budgetKey,
            id,
            amountAtoms,
            mode,
            maxPerRequestAtoms: cap,
            maxPerHourAtoms: cap,
            nowMs: start + elapsed,
          });
        expect(await grant("a", first, 0, "UP_TO")).toBe(first);
        expect(await grant("b", second, 1, "UP_TO")).toBe(second);
        expect(await grant("a", cap - second, 2, "CHECK")).toBe(cap - second);
        expect(await grant("a", cap - second + 1n, 3, "ALL_OR_NOTHING")).toBe(0n);
        expect(await grant("a", 0n, 4, "CHECK")).toBe(0n);
        for (const [elapsed, used] of [
          [3_599_999, first + second],
          [3_600_000, second],
          [3_600_001, 0n],
        ] as const) {
          expect(await grant("c", cap - used, elapsed, "CHECK")).toBe(cap - used);
          expect(await grant("c", cap - used + 1n, elapsed, "CHECK")).toBe(0n);
        }
      });
    });
  });

  test("symptom: NaN, Infinity, fractional, negative, or out-of-range inputs bypass quota, subsidy, tombstone, and edge IP guards", async () => {
    await runOnBothBackends("validation", async (qg) => {
      const orgId = nextId("org");
      const nowMs = Date.now();
      await qg.syncBalance(makeOrgSnap(orgId, 10_000n, 1n));

      const baseReserve = {
        requestId: nextId("r"),
        organizationId: orgId,
        apiKeyId: "k1",
        modelId: "m1",
        maxEstAtoms: 10n,
        estTokens: 10n,
        ttlMs: 30_000,
        nowMs,
      };
      for (const bad of [
        { ...baseReserve, ttlMs: Number.NaN },
        { ...baseReserve, ttlMs: 0 },
        { ...baseReserve, ttlMs: 0.5 },
        { ...baseReserve, nowMs: Number.NaN },
        { ...baseReserve, orgRpmLimit: 1.5 },
        { ...baseReserve, keyMaxConcurrency: -1 },
        { ...baseReserve, tpmLimit: MAX_SAFE_TPM_LIMIT + 1n },
        { ...baseReserve, estTokens: -1n },
      ]) {
        await expect(qg.reserve(bad)).rejects.toThrow();
      }

      await expect(
        qg.keepHold({
          organizationId: orgId,
          requestId: "r1",
          holdAtoms: -1n,
          actualTokens: 0n,
          ttlMs: 1_000,
        }),
      ).rejects.toThrow();
      await expect(
        qg.keepHold({
          organizationId: orgId,
          requestId: "r1",
          holdAtoms: 10n,
          actualTokens: 0n,
          ttlMs: Number.NaN,
        }),
      ).rejects.toThrow();
      await expect(
        qg.syncSettleBatch([
          {
            organizationId: orgId,
            requestId: "r1",
            orgBalance: makeOrgSnap(orgId, 10_000n, 2n),
            actualTokens: -1n,
          },
        ]),
      ).rejects.toThrow();
      await expect(
        qg.syncSettleBatch([
          {
            organizationId: orgId,
            requestId: "r1",
            orgBalance: makeOrgSnap(orgId, 10_000n, 2n),
            keySpend: {
              apiKeyId: "k1",
              windowKey: "2025-02-30",
              currency: "USD",
              spentAtoms: 10n,
              spendVersion: 1n,
            },
          },
        ]),
      ).rejects.toThrow();
      await expect(qg.renewHoldBatch([{ orgId, requestId: "r1", ttlMs: 0 }])).rejects.toThrow();
      await expect(
        qg.applySubsidy({
          budgetKey: "b1",
          id: "i1",
          amountAtoms: 10n,
          mode: "ALL_OR_NOTHING",
          maxPerRequestAtoms: 10n,
          maxPerHourAtoms: MAX_INT64_ATOMS + 1n,
          nowMs,
        }),
      ).rejects.toThrow();
      await expect(
        qg.countRequest({
          organizationId: orgId,
          apiKeyId: "k1",
          orgRpmLimit: 1.5,
          rpmLimit: null,
          nowMs,
        }),
      ).rejects.toThrow();
      await expect(
        qg.countRequest({
          organizationId: orgId,
          apiKeyId: "k1",
          orgRpmLimit: 10,
          rpmLimit: null,
          nowMs: Number.NaN,
        }),
      ).rejects.toThrow();
      await expect(qg.reserve({ ...baseReserve, nowMs: -0.5 })).rejects.toThrow();
      await expect(qg.topUpHold(orgId, "r1", 10n, { nowMs: Number.NaN })).rejects.toThrow();
      await expect(qg.revokeKeyTombstone("k1", Number.NaN)).rejects.toThrow();
      await expect(qg.revokeKeyTombstone("k1", -1)).rejects.toThrow();

      await qg.revokeKeyTombstone("k-subsec", 0.5);
      expect(await qg.isKeyRevoked("k-subsec")).toBe(true);
    });

    const mem = createMemoryQuotaGuard();
    const red = createRedisQuotaGuard(redis!.url, { keyPrefix: `qb-parity-${Date.now()}` });
    try {
      const orgA = nextId("org-par-a");
      const orgB = nextId("org-par-b");
      const initA = makeOrgSnap(orgA, 1_000n, 1n, { hydratedAsOfMs: 1_000 });
      const initB = makeOrgSnap(orgB, 1_000n, 1n, { hydratedAsOfMs: 1_000 });
      await Promise.all([
        mem.syncBalance(initA),
        red.syncBalance(initA),
        mem.syncBalance(initB),
        red.syncBalance(initB),
      ]);

      const batchA = [
        {
          organizationId: orgA,
          requestId: "",
          orgBalance: makeOrgSnap(orgA, 1_000n, 1n, { hydratedAsOfMs: 2_000 }),
        },
        {
          organizationId: orgA,
          requestId: "",
          orgBalance: makeOrgSnap(orgA, 900n, 2n, { hydratedAsOfMs: 3_000 }),
        },
      ];
      const [memResA, redResA] = await Promise.all([
        mem.syncSettleBatch(batchA),
        red.syncSettleBatch(batchA),
      ]);
      expect(memResA.map((r) => r.orgUpdated)).toEqual([false, true]);
      expect(redResA.map((r) => r.orgUpdated)).toEqual([false, true]);

      const batchB = [
        {
          organizationId: orgB,
          requestId: "",
          orgBalance: makeOrgSnap(orgB, 800n, 1n, { hydratedAsOfMs: 2_000 }),
        },
        {
          organizationId: orgB,
          requestId: "",
          orgBalance: makeOrgSnap(orgB, 1_000n, 1n, { hydratedAsOfMs: 3_000 }),
        },
      ];
      const [memResB, redResB] = await Promise.all([
        mem.syncSettleBatch(batchB),
        red.syncSettleBatch(batchB),
      ]);
      expect(memResB.map((r) => r.orgUpdated)).toEqual([false, false]);
      expect(redResB.map((r) => r.orgUpdated)).toEqual([false, false]);
      expect((await mem.inspectOrgState(orgB))?.hydratedAsOfMs).toBe(1_000);
      expect((await red.inspectOrgState(orgB))?.hydratedAsOfMs).toBe(1_000);
    } finally {
      await mem.close();
      await red.close();
    }

    const ipGuard = createRedisEdgeIpGuard(redis!.url, {
      keyPrefix: `edge-bnd-${Date.now()}`,
    });
    try {
      expect(
        (await ipGuard.checkBeforeAuth("203.0.113.1", { ipRpmLimit: Number.NaN })).allowed,
      ).toBe(true);
      expect(
        await ipGuard.recordAuthFailure("203.0.113.1", {
          failLimit: Number.POSITIVE_INFINITY,
          blockSec: Number.NaN,
        }),
      ).toEqual({ blocked: false, count: 0, retryAfterMs: 0 });
      expect((await ipGuard.checkBeforeAuth("203.0.113.1", { ipRpmLimit: 10 })).allowed).toBe(true);
    } finally {
      await ipGuard.close();
    }
  });
});
