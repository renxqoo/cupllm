import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import type { SQL } from "bun";
import {
  type QuotaGuard,
  calibrateAsyncTaskCharge,
  createMemoryQuotaGuard,
  createRedisQuotaGuard,
  createSettlementBatcher,
  refreshUsageDailyRollups,
} from "../index.ts";
import { startTestRedis, type TestRedis, waitFor, makeOrgSnap } from "./redis-fixture.ts";

const ORG_A = "00000000-0000-7000-8000-000000009001";
const KEY_1 = "00000000-0000-7000-8000-000000009011";
const MODEL_1 = "00000000-0000-7000-8000-000000009021";
const TASK_1 = "00000000-0000-7000-8000-000000009031";
const CHARGE_1 = "00000000-0000-7000-8000-000000009041";

let redis: TestRedis | null = null;
let redisUrl = "";
let orgSeq = 900;

function nextOrgId(): string {
  orgSeq += 1;
  return `00000000-0000-7000-8000-${String(orgSeq).padStart(12, "0")}`;
}

async function warmUpOrg(
  qg: QuotaGuard,
  orgId: string,
  count: number,
  avail: bigint,
  startVer: bigint,
  tag: string,
): Promise<{ avail: bigint; ver: bigint }> {
  let curAvail = avail;
  let ver = startVer;
  const reqs = Array.from({ length: count }, (_, i) => `warm-${tag}-${i}`);
  const admitted = await Promise.all(
    reqs.map((requestId) =>
      qg.reserve({
        organizationId: orgId,
        requestId,
        maxEstAtoms: 100n,
      }),
    ),
  );
  expect(admitted.every((r) => r.status === "OK")).toBe(true);
  curAvail -= BigInt(count) * 10n;
  ver += 1n;
  const snap = makeOrgSnap(orgId, curAvail, ver);
  await qg.syncSettleBatch(
    reqs.map((requestId) => ({
      organizationId: orgId,
      requestId,
      orgBalance: snap,
      actualCostAtoms: 10n,
    })),
  );
  return { avail: curAvail, ver };
}

beforeAll(async () => {
  redis = await startTestRedis();
  redisUrl = redis.url;
});

afterAll(async () => {
  await redis?.stop();
});

describe("Deep review defect regressions", () => {
  afterEach(() => {
    setSystemTime();
  });

  test.each(
    [1, 3, 6].flatMap((instanceCount) => [2, 25, 200].map((limit) => ({ instanceCount, limit }))),
  )(
    "property: $instanceCount gateways enforce exactly $limit inflight holds during a burst and release all weight",
    async ({ instanceCount, limit }) => {
      setSystemTime(new Date());
      const prefix = "stg_rev_conc";
      const total = limit + 60;
      const guards = Array.from({ length: instanceCount }, (_, idx) =>
        createRedisQuotaGuard(redisUrl, {
          keyPrefix: prefix,
          defaultGwId: `gw-conc-${idx}`,
        }),
      );
      try {
        const orgId = nextOrgId();
        let avail = 100_000_000n;
        let ver = 1n;
        await guards[0]!.syncBalance(makeOrgSnap(orgId, avail, ver));
        for (let i = 0; i < instanceCount; i++) {
          const w = await warmUpOrg(guards[i]!, orgId, 24, avail, ver, `g${i}`);
          avail = w.avail;
          ver = w.ver;
        }

        const burst: { guardIdx: number; requestId: string }[] = [];
        for (let i = 0; i < total; i++) {
          burst.push({ guardIdx: i % instanceCount, requestId: `conc-req-${i}` });
        }
        const results = await Promise.all(
          burst.map(({ guardIdx, requestId }) =>
            guards[guardIdx]!.reserve({
              organizationId: orgId,
              requestId,
              maxEstAtoms: 100n,
              orgMaxConcurrency: limit,
            }),
          ),
        );

        const okEntries = burst.filter((_, i) => results[i]!.status === "OK");
        const concRejected = results.filter(
          (r) => r.status === "REJECT" && r.reason === "ORG_CONCURRENCY_LIMIT",
        );
        expect(okEntries.length).toBe(limit);
        expect(okEntries.length + concRejected.length).toBe(total);
        expect(concRejected.length).toBe(60);

        const peak = await guards[0]!.inspectOrgState(orgId);
        expect(peak?.inflight).toBe(limit);
        expect(peak!.holdsCount).toBe(peak!.inflight);

        const firstOk = okEntries[0]!;
        const topUpRes = await guards[firstOk.guardIdx]!.topUpHold(
          orgId,
          firstOk.requestId,
          60_000n,
        );
        expect(topUpRes.status).toBe("OK");
        const afterTopUp = await guards[0]!.inspectOrgState(orgId);
        expect(afterTopUp?.inflight).toBe(peak?.inflight);

        await Promise.all(
          okEntries.map(({ guardIdx, requestId }) =>
            guards[guardIdx]!.releaseHold(orgId, requestId),
          ),
        );

        const end = await guards[0]!.inspectOrgState(orgId);
        expect([end?.holdsCount, end?.inflight, end?.reservedAtoms]).toEqual([0, 0, 0n]);

        const singleGuard = guards[0]!;
        const singleOrgId = nextOrgId();
        await singleGuard.syncBalance(makeOrgSnap(singleOrgId, 100_000_000n, 1n));
        await warmUpOrg(singleGuard, singleOrgId, 24, 100_000_000n, 1n, "single");
        const leaseInit = await singleGuard.reserve({
          organizationId: singleOrgId,
          requestId: "topup-ex-0",
          maxEstAtoms: 100n,
          orgMaxConcurrency: limit,
        });
        expect(leaseInit.status).toBe("OK");
        const beforeLeaseTopUp = await singleGuard.inspectOrgState(singleOrgId);
        expect(beforeLeaseTopUp?.holdsCount).toBe(1);
        expect(beforeLeaseTopUp?.inflight).toBe(1);
        expect(beforeLeaseTopUp?.reservedAtoms).toBe(100n);

        const leaseTopUp = await singleGuard.reserve({
          organizationId: singleOrgId,
          requestId: "topup-ex-1",
          maxEstAtoms: 60_000n,
          orgMaxConcurrency: limit,
        });
        expect(leaseTopUp.status).toBe("OK");
        const afterLeaseTopUp = await singleGuard.inspectOrgState(singleOrgId);
        expect(afterLeaseTopUp?.holdsCount).toBe(2);
        expect(afterLeaseTopUp?.inflight).toBe(2);
        expect(afterLeaseTopUp!.reservedAtoms).toBe(60_100n);

        await singleGuard.releaseHold(singleOrgId, "topup-ex-0");
        await singleGuard.releaseHold(singleOrgId, "topup-ex-1");
        const afterTopUpEnd = await singleGuard.inspectOrgState(singleOrgId);
        expect([
          afterTopUpEnd?.holdsCount,
          afterTopUpEnd?.inflight,
          afterTopUpEnd?.reservedAtoms,
        ]).toEqual([0, 0, 0n]);
      } finally {
        await Promise.all(guards.map((g) => g.close()));
      }
    },
  );

  test("symptom: dead-gateway sweep and invalidated lease settlement conserve inflight weight and do not pin unused atoms", async () => {
    setSystemTime(new Date());
    const prefix = "stg_rev_pin";
    const gw = createRedisQuotaGuard(redisUrl, {
      keyPrefix: prefix,
      defaultGwId: "gw-pin",
    });
    const worker = createRedisQuotaGuard(redisUrl, {
      keyPrefix: prefix,
      defaultGwId: "worker-pin",
    });
    try {
      const org1 = nextOrgId();
      await gw.syncBalance(makeOrgSnap(org1, 10_000_000n, 1n));
      await warmUpOrg(gw, org1, 24, 10_000_000n, 1n, "pin1");
      const r1 = await gw.reserve({
        organizationId: org1,
        requestId: "kill-conc-1",
        maxEstAtoms: 100n,
        orgMaxConcurrency: 200,
      });
      expect(r1.status).toBe("OK");
      const beforeKill = await worker.inspectOrgState(org1);
      expect(beforeKill?.holdsCount).toBe(1);
      expect(beforeKill?.inflight).toBe(1);

      const swept = await worker.sweepOrphanHolds({ deadGraceMs: 0 });
      expect(swept).toEqual({ orgsScanned: 1, holdsSwept: 1 });
      const afterKill = await worker.inspectOrgState(org1);
      expect([afterKill?.holdsCount, afterKill?.inflight, afterKill?.reservedAtoms]).toEqual([
        0,
        0,
        0n,
      ]);

      const org2 = nextOrgId();
      await gw.syncBalance(makeOrgSnap(org2, 10_000_000n, 1n));
      const w2 = await warmUpOrg(gw, org2, 24, 10_000_000n, 1n, "pin2");
      const h1 = await gw.reserve({
        organizationId: org2,
        requestId: "inv-1",
        maxEstAtoms: 1_000n,
        orgMaxConcurrency: 200,
      });
      const h2 = await gw.reserve({
        organizationId: org2,
        requestId: "inv-2",
        maxEstAtoms: 1_000n,
        orgMaxConcurrency: 200,
      });
      expect(h1.status).toBe("OK");
      expect(h2.status).toBe("OK");

      await worker.publishConfigEpoch();
      await waitFor(async () => {
        const st = await worker.inspectOrgState(org2);
        return st && st.reservedAtoms === 2_000n ? st : null;
      }, 2_000);

      const settleSnap = makeOrgSnap(org2, w2.avail - 200n, w2.ver + 1n);
      await gw.syncSettleBatch([
        {
          organizationId: org2,
          requestId: "inv-1",
          orgBalance: settleSnap,
          actualCostAtoms: 200n,
        },
      ]);

      const mid = await worker.inspectOrgState(org2);
      expect(mid?.reservedAtoms).toBe(1_000n);
      expect(mid?.inflight).toBe(1);

      await gw.releaseHold(org2, "inv-2");
      const fin = await worker.inspectOrgState(org2);
      expect([fin?.holdsCount, fin?.inflight, fin?.reservedAtoms]).toEqual([0, 0, 0n]);
    } finally {
      await gw.close();
      await worker.close();
    }
  });

  test.each([
    [200n, 0n, 0n, 0n, 0n, 800n],
    [0n, 200n, 0n, 0n, 0n, 0n],
    [0n, 0n, 200n, 0n, 0n, 1n],
    [0n, 0n, 0n, 200n, 0n, 999n],
    [0n, 0n, 0n, 0n, 200n, 1000n],
    [19n, 30n, 40n, 50n, 61n, 500n],
  ] as const)(
    "TPM counts input %s, read %s and writes %s/%s/%s once without adding %s reasoning tokens twice",
    async (
      inputTokens,
      cacheReadTokens,
      cacheWrite5mTokens,
      cacheWrite1hTokens,
      cacheWrite12hTokens,
      reasoningTokens,
    ) => {
      const now = 360_000;
      const qg = createMemoryQuotaGuard({ now: () => now, defaultGwId: "gw-tpm" });
      await qg.syncBalance(makeOrgSnap(ORG_A, 1_000_000_000n, 1n, { hydratedAsOfMs: now }));

      const reqId = "01960000-0000-7000-8000-000000009101";
      const reserved = await qg.reserve({
        organizationId: ORG_A,
        requestId: reqId,
        apiKeyId: KEY_1,
        maxEstAtoms: 100n,
        tpmLimit: 2_000n,
        estTokens: 1_500n,
      });
      expect(reserved.status).toBe("OK");

      const fakeTx = Object.assign(
        async (strings: TemplateStringsArray) => {
          const q = strings.join("?");
          if (q.includes("FROM public.wallets") && q.includes("FOR UPDATE")) {
            return [
              {
                organization_id: ORG_A,
                currency: "USD",
                cash_atoms: "1000000000",
                balance_version: "1",
                frozen_debt: false,
                now_ms: String(now),
                epoch_min: "6000",
              },
            ];
          }
          if (q.includes("INSERT INTO public.usage_charges")) return { affectedRows: 1 };
          return [];
        },
        { array: (v: unknown) => v, json: (v: unknown) => v },
      );
      const fakeDb = {
        begin: async (_iso: string, fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
      } as unknown as SQL;

      const batcher = createSettlementBatcher(fakeDb, qg, { lowLoadFlushMs: 1 });
      try {
        const res = await batcher.submit({
          requestId: reqId,
          organizationId: ORG_A,
          apiKeyId: KEY_1,
          modelId: MODEL_1,
          operation: "chat",
          status: "SETTLED",
          inputTokens,
          cacheReadTokens,
          cacheWrite5mTokens,
          cacheWrite1hTokens,
          cacheWrite12hTokens,
          outputTokens: 1_000n,
          reasoningTokens,
          customerCurrency: "USD",
          customerCostAtoms: 50n,
        });
        expect(res.status).toBe("COMMITTED");

        const tooLarge = await qg.reserve({
          organizationId: ORG_A,
          requestId: "01960000-0000-7000-8000-000000009102",
          apiKeyId: KEY_1,
          maxEstAtoms: 10n,
          tpmLimit: 2_000n,
          estTokens: 801n,
        });
        expect(tooLarge.status).toBe("REJECT");
        if (tooLarge.status === "REJECT") expect(tooLarge.reason).toBe("RATE_LIMIT_TPM");

        const exactRemaining = await qg.reserve({
          organizationId: ORG_A,
          requestId: "01960000-0000-7000-8000-000000009103",
          apiKeyId: KEY_1,
          maxEstAtoms: 10n,
          tpmLimit: 2_000n,
          estTokens: 800n,
        });
        expect(exactRemaining.status).toBe("OK");
        if (exactRemaining.status === "OK") {
          expect(exactRemaining.rateLimit?.tokens?.remaining).toBe(0);
        }
      } finally {
        await batcher.drain();
        await qg.close();
      }
    },
  );

  test("symptom: calibrateAsyncTaskCharge locks async_tasks before wallets causing AB-BA deadlock and omits batch_request_ids on surcharge", async () => {
    const preReadQueries: string[] = [];
    const txLockOrder: string[] = [];
    let chargeSelectSql = "";
    let insertedAdjReqId = "";
    let insertedTxSql = "";
    let insertedTxBatchReqIds: unknown = null;

    const fakeTx = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?");
        if (q.includes("FROM public.wallets") && q.includes("FOR UPDATE")) {
          txLockOrder.push("wallets");
          return [
            {
              organization_id: ORG_A,
              currency: "USD",
              cash_atoms: "100000",
              balance_version: "5",
              frozen_debt: false,
            },
          ];
        }
        if (q.includes("FROM public.async_tasks") && q.includes("FOR UPDATE")) {
          txLockOrder.push("async_tasks");
          return [
            {
              id: TASK_1,
              organization_id: ORG_A,
              api_key_id: KEY_1,
              charge_id: CHARGE_1,
              status: "SUCCEEDED",
              result_json: {},
            },
          ];
        }
        if (q.includes("FROM public.usage_charges") && q.includes("FOR UPDATE")) {
          txLockOrder.push("usage_charges");
          chargeSelectSql = q;
          return [
            {
              id: CHARGE_1,
              organization_id: ORG_A,
              api_key_id: KEY_1,
              member_user_id: null,
              model_id: MODEL_1,
              channel_id: null,
              channel_key_id: null,
              operation: "videos",
              customer_currency: "USD",
              customer_cost_atoms: "1000",
              refunded_atoms: "0",
              subsidy_atoms: "0",
              spend_window_key: null,
              supplier_currency: "USD",
              cache_write_5m_tokens: "0",
              cache_write_1h_tokens: "0",
              cache_write_12h_tokens: "0",
              supplier_cost_atoms: "500",
              supplier_cost_usd_atoms: "500",
              fx_rate_snapshot: null,
              created_at_iso: "2026-12-21T00:00:00.123456Z",
            },
          ];
        }
        if (q.includes("INSERT INTO public.usage_charges")) {
          insertedAdjReqId = String(values[1]);
          return [];
        }
        if (q.includes("INSERT INTO public.wallet_transactions")) {
          insertedTxSql = q;
          insertedTxBatchReqIds = values.findLast((v) => Array.isArray(v));
          return [];
        }
        if (q.includes("FROM public.wallets") && q.includes("sub_atoms")) {
          return [
            {
              organization_id: ORG_A,
              currency: "USD",
              cash_atoms: "99500",
              balance_version: "6",
              frozen_debt: false,
              hydrated_as_of_ms: "1700000000000",
              grant_atoms: "0",
              sub_atoms: "0",
              next_expiry_ms: "0",
            },
          ];
        }
        return [];
      },
      { array: (v: unknown) => v, json: (v: unknown) => v },
    );

    const fakeDb = Object.assign(
      async (strings: TemplateStringsArray) => {
        const q = strings.join("?");
        preReadQueries.push(q);
        if (q.includes("FROM public.async_tasks")) {
          return [
            {
              organization_id: ORG_A,
              charge_id: CHARGE_1,
              charge_created_at: "2026-12-21T00:00:00.123456Z",
            },
          ];
        }
        return [];
      },
      {
        begin: async (_iso: string, fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
      },
    ) as unknown as SQL;

    const res = await calibrateAsyncTaskCharge(fakeDb, null, {
      taskId: TASK_1,
      actualCustomerCostAtoms: 1_500n,
    });

    expect(res.status).toBe("SURCHARGED");
    expect(res.deltaAtoms).toBe(500n);
    expect(preReadQueries.length).toBeGreaterThanOrEqual(1);
    expect(txLockOrder).toEqual(["wallets", "async_tasks", "usage_charges"]);
    expect(chargeSelectSql).toContain("created_at =");
    expect(insertedTxSql).toContain("batch_request_ids");
    expect(insertedAdjReqId).not.toBe("");
    expect(insertedTxBatchReqIds).toEqual([insertedAdjReqId]);
  });

  test("calibrateAsyncTaskCharge refund branch also locks wallets before async_tasks and usage_charges with created_at partition pruning", async () => {
    const txLockOrder: string[] = [];
    const chargeQueries: string[] = [];

    const fakeTx = Object.assign(
      async (strings: TemplateStringsArray) => {
        const q = strings.join("?");
        if (q.includes("FROM public.wallets") && q.includes("FOR UPDATE")) {
          txLockOrder.push("wallets");
          return [
            {
              organization_id: ORG_A,
              currency: "USD",
              cash_atoms: "100000",
              balance_version: "5",
              frozen_debt: false,
            },
          ];
        }
        if (q.includes("FROM public.async_tasks") && q.includes("FOR UPDATE")) {
          txLockOrder.push("async_tasks");
          return [
            {
              id: TASK_1,
              organization_id: ORG_A,
              api_key_id: KEY_1,
              charge_id: CHARGE_1,
              status: "SUCCEEDED",
              result_json: {},
            },
          ];
        }
        if (q.includes("FROM public.usage_charges") && q.includes("FOR UPDATE")) {
          txLockOrder.push("usage_charges");
          chargeQueries.push(q);
          return [
            {
              id: CHARGE_1,
              organization_id: ORG_A,
              api_key_id: KEY_1,
              member_user_id: null,
              model_id: MODEL_1,
              channel_id: null,
              channel_key_id: null,
              operation: "videos",
              customer_currency: "USD",
              customer_cost_atoms: "1000",
              subsidy_atoms: "0",
              spend_window_key: null,
              cash_deducted_atoms: "1000",
              refunded_atoms: "0",
              supplier_currency: "USD",
              cache_write_5m_tokens: "0",
              cache_write_1h_tokens: "0",
              cache_write_12h_tokens: "0",
              supplier_cost_atoms: "500",
              supplier_cost_usd_atoms: "500",
              fx_rate_snapshot: null,
              day: "2026-12-21",
              created_at_iso: "2026-12-21T00:00:00.123456Z",
            },
          ];
        }
        if (q.includes("FROM public.wallets") && q.includes("sub_atoms")) {
          return [
            {
              organization_id: ORG_A,
              currency: "USD",
              cash_atoms: "100400",
              balance_version: "6",
              frozen_debt: false,
              hydrated_as_of_ms: "1700000000000",
              grant_atoms: "0",
              sub_atoms: "0",
              next_expiry_ms: "0",
            },
          ];
        }
        return [];
      },
      { array: (v: unknown) => v, json: (v: unknown) => v },
    );

    const fakeDb = Object.assign(
      async (strings: TemplateStringsArray) => {
        const q = strings.join("?");
        if (q.includes("FROM public.async_tasks")) {
          return [
            {
              organization_id: ORG_A,
              charge_id: CHARGE_1,
              charge_created_at: "2026-12-21T00:00:00.123456Z",
            },
          ];
        }
        return [];
      },
      {
        begin: async (_iso: string, fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
      },
    ) as unknown as SQL;

    const res = await calibrateAsyncTaskCharge(fakeDb, null, {
      taskId: TASK_1,
      actualCustomerCostAtoms: 600n,
    });
    expect(res.status).toBe("REFUNDED");
    expect(res.deltaAtoms).toBe(-400n);
    expect(txLockOrder.slice(0, 3)).toEqual(["wallets", "async_tasks", "usage_charges"]);
    expect(chargeQueries.every((q) => q.includes("created_at ="))).toBe(true);
  });

  test("symptom: refreshUsageDailyRollups unordered LIMIT 1 probe pulls unbounded XID range instead of min(commit_xid)", async () => {
    const queries: string[] = [];
    const fakeTx = Object.assign(
      async (strings: TemplateStringsArray) => {
        const q = strings.join("?");
        queries.push(q);
        if (q.includes("usage_rollup_watermark") && q.includes("FOR UPDATE")) {
          return [
            { value: { last_commit_xid: "100", last_id: "00000000-0000-0000-0000-000000000000" } },
          ];
        }
        if (q.includes("safe_xmin")) {
          return [{ safe_xmin: "10000", sample_xid: "105" }];
        }
        if (q.includes("WITH batch AS")) {
          return [{ processed_rows: "50", upserted_buckets: "2" }];
        }
        return [];
      },
      { array: (v: unknown) => v, json: (v: unknown) => v },
    );
    const fakeDb = {
      begin: async (_iso: string, fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
    } as unknown as SQL;

    const res = await refreshUsageDailyRollups(fakeDb, 100);
    const probeQuery = queries.find((q) => q.includes("safe_xmin")) ?? "";
    expect(probeQuery).toContain("min(public.xid8_to_int8(uc.commit_xid))::text");
    expect(probeQuery).not.toContain("LIMIT 1");
    expect(res.watermark).toEqual({
      last_commit_xid: "124",
      last_id: "ffffffff-ffff-ffff-ffff-ffffffffffff",
    });
    expect(res.hasMore).toBe(true);
  });
});

test.each([1, 23, 24, 65])(
  "after %i completed requests every outstanding hold is visible and unique across gateways",
  async (count) => {
    const organizationId = nextOrgId();
    const keyPrefix = "stg_shared_holds";
    const first = createRedisQuotaGuard(redisUrl, { keyPrefix, defaultGwId: "first" });
    const second = createRedisQuotaGuard(redisUrl, { keyPrefix, defaultGwId: "second" });
    try {
      await first.syncBalance(makeOrgSnap(organizationId, 10_000_000n, 1n));
      await warmUpOrg(first, organizationId, count, 10_000_000n, 1n, "shared");
      const request = { organizationId, requestId: "same-request", maxEstAtoms: 100n };
      expect((await first.reserve(request)).status).toBe("OK");
      expect(await second.reserve(request)).toMatchObject({
        status: "REJECT",
        reason: "DUPLICATE_REQUEST",
      });
      expect(await second.topUpHold(organizationId, request.requestId, 11n)).toEqual({
        status: "OK",
        newHoldAtoms: 111n,
      });
      expect(await second.inspectOrgState(organizationId)).toMatchObject({
        holdsCount: 1,
        inflight: 1,
        reservedAtoms: 111n,
      });
      expect(await second.releaseHold(organizationId, request.requestId)).toBe(true);
      expect(await first.inspectOrgState(organizationId)).toMatchObject({
        holdsCount: 0,
        inflight: 0,
        reservedAtoms: 0n,
      });
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  },
);
