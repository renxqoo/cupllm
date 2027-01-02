import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RedisClient } from "bun";
import { BILLING_LUA_SCRIPTS, createRedisQuotaGuard, QuotaUnavailableError } from "../index.ts";
import { makeKeySnap, makeOrgSnap, startTestRedis, type TestRedis } from "./redis-fixture.ts";

let redis: TestRedis | null = null;
let redisUrl = "";
let rawRedis: RedisClient | null = null;
let orgSeq = 500;

function nextOrgId(): string {
  orgSeq += 1;
  return `00000000-0000-7000-8000-${String(orgSeq).padStart(12, "0")}`;
}

function nextKeyId(n: number): string {
  return `00000000-0000-7000-9000-${String(n).padStart(12, "0")}`;
}

async function countEvalAndSha(): Promise<number> {
  const info = String(await rawRedis!.send("INFO", ["commandstats"]));
  return [...info.matchAll(/^cmdstat_(?:evalsha|eval):calls=(\d+)/gm)].reduce(
    (sum, m) => sum + Number(m[1]),
    0,
  );
}

beforeAll(async () => {
  redis = await startTestRedis();
  redisUrl = redis.url;
  rawRedis = new RedisClient(redisUrl);
  await rawRedis.connect();
});

afterAll(async () => {
  rawRedis?.close();
  await redis?.stop();
});

describe("Cross-org Redis multi-org batching and fast checkpoint matching", () => {
  test("property: unlimited neighbors never inherit RPM or TPM counters from a limited request", async () => {
    const guard = createRedisQuotaGuard(redisUrl, { keyPrefix: "mixed-rate" });
    try {
      for (let first = 0; first < 256; first += 32) {
        const tenants = Array.from({ length: 32 }, (_, i) => ({
          organizationId: nextOrgId(),
          apiKeyId: nextKeyId(first + i),
          modelId: "model",
          mask: first + i,
        }));
        await Promise.all(
          tenants.map((t) => guard.syncBalance(makeOrgSnap(t.organizationId, 1000n, 1n))),
        );
        const requests = tenants.flatMap(({ mask, ...scope }) =>
          [0, mask, 0, mask, mask].map((m, index) => ({
            ...scope,
            requestId: `mixed-${mask}-${index}`,
            maxEstAtoms: 1n,
            estTokens: 2n,
            orgRpmLimit: m & 1 ? 2 : 0,
            rpmLimit: m & 2 ? 2 : 0,
            orgModelRpmLimit: m & 4 ? 2 : 0,
            keyModelRpmLimit: m & 8 ? 2 : 0,
            orgTpmLimit: m & 16 ? 4n : 0n,
            tpmLimit: m & 32 ? 4n : 0n,
            orgModelTpmLimit: m & 64 ? 4n : 0n,
            keyModelTpmLimit: m & 128 ? 4n : 0n,
          })),
        );
        const results = await Promise.all(requests.map((req) => guard.reserve(req)));
        for (const [i, { mask }] of tenants.entries()) {
          const [before, limited, after, second, repeat] = results.slice(i * 5, i * 5 + 5);
          expect(
            [before?.status, limited?.status, after?.status, second?.status],
            String(mask),
          ).toEqual(["OK", "OK", "OK", "OK"]);
          if (
            before?.status !== "OK" ||
            limited?.status !== "OK" ||
            after?.status !== "OK" ||
            second?.status !== "OK"
          )
            throw new Error(String(mask));
          expect([before.rateLimit, after.rateLimit], String(mask)).toEqual([undefined, undefined]);
          expect(
            [limited.rateLimit?.requests?.remaining, limited.rateLimit?.tokens?.remaining],
            String(mask),
          ).toEqual([mask & 15 ? 1 : undefined, mask & 240 ? 2 : undefined]);
          expect(
            [second.rateLimit?.requests?.remaining, second.rateLimit?.tokens?.remaining],
            String(mask),
          ).toEqual([mask & 15 ? 0 : undefined, mask & 240 ? 0 : undefined]);
          expect(repeat, String(mask)).toMatchObject(
            mask
              ? { status: "REJECT", reason: mask & 15 ? "RATE_LIMIT_RPM" : "RATE_LIMIT_TPM" }
              : { status: "OK" },
          );
        }
      }
    } finally {
      await guard.close();
    }
  });

  test("property: interrupted finalization cannot release a neighboring hold on settlement retry", async () => {
    const prefix = "retry-hold";
    const guard = createRedisQuotaGuard(redisUrl, { keyPrefix: prefix });
    try {
      for (const cost of [0n, 1n, 99n, 100n]) {
        const organizationId = nextOrgId();
        const apiKeyId = nextKeyId(800 + Number(cost));
        const requestId = nextOrgId();
        const counter = `${prefix}:conc:key:${apiKeyId}`;
        await guard.syncBalance(makeOrgSnap(organizationId, 1000n, 1n));
        for (const [id, amount] of [
          [requestId, 100n],
          [nextOrgId(), 137n],
        ] as const) {
          expect(
            (
              await guard.reserve({
                organizationId,
                apiKeyId,
                requestId: id,
                maxEstAtoms: amount,
                keyMaxConcurrency: 2,
              })
            ).status,
          ).toBe("OK");
        }
        await rawRedis!.send("RENAME", [counter, counter + ":saved"]);
        await rawRedis!.send("SET", [counter, "invalid"]);
        const item = {
          id: requestId,
          requestId,
          organizationId,
          apiKeyId,
          modelId: nextOrgId(),
          operation: "chat",
          status: "SETTLED",
          customerCurrency: "USD",
          customerCostAtoms: cost,
          createdAt: new Date().toISOString(),
        } as const;
        await expect(guard.settlementJournal!.record([item], Date.now() + 30000)).rejects.toThrow(
          QuotaUnavailableError,
        );
        await rawRedis!.send("RENAME", [counter + ":saved", counter]);
        await guard.syncSettleBatch([
          { organizationId, requestId, orgBalance: makeOrgSnap(organizationId, 1000n - cost, 2n) },
        ]);
        expect(await guard.inspectOrgState(organizationId), String(cost)).toMatchObject({
          reservedAtoms: 137n,
          inflight: 1,
          holdsCount: 1,
        });
        expect(await rawRedis!.send("GET", [counter])).toBe("1");
      }
    } finally {
      await guard.close();
    }
  });

  test("cross-org RESERVE_MULTI and cross-lane SYNC_SETTLE_MULTI preserve isolation and batch boundaries when callers reuse arrays", async () => {
    const prefix = "stg_multi_org";
    const qg = createRedisQuotaGuard(redisUrl, { keyPrefix: prefix, defaultGwId: "gw-multi" });
    try {
      const orgs = Array.from({ length: 8 }, () => nextOrgId());
      const keys = orgs.map((_, i) => nextKeyId(700 + i));
      const userId = "00000000-0000-7000-8000-000000007777";
      const unhydratedOrg = nextOrgId();
      const revokedHash = "multi-revoked-hash";
      await qg.revokeKeyTombstone(revokedHash);

      await Promise.all(
        orgs.map(async (orgId, i) => {
          await qg.syncBalance(makeOrgSnap(orgId, i === 7 ? 50n : 100_000n, 1n));
          await qg.hydrateKey(makeKeySnap(keys[i]!, "LIFETIME", 0n, 1n));
          if (i === 0) {
            await qg.syncMemberAllocation({
              organizationId: orgId,
              userId,
              currency: "USD",
              allocatedAtoms: 10_000n,
              spentAtoms: 0n,
              allocationVersion: 1n,
              expiresAtMs: 0,
              revoked: false,
            });
          }
        }),
      );

      await Promise.all([
        qg.reserve({ organizationId: orgs[0]!, requestId: "multi-warm-a", maxEstAtoms: 1n }),
        qg.reserve({ organizationId: orgs[1]!, requestId: "multi-warm-b", maxEstAtoms: 1n }),
      ]);
      await qg.syncSettleBatch([
        {
          organizationId: orgs[0]!,
          requestId: "multi-warm-a",
          orgBalance: makeOrgSnap(orgs[0]!, 100_000n, 2n),
        },
        {
          organizationId: orgs[1]!,
          requestId: "multi-warm-b",
          orgBalance: makeOrgSnap(orgs[1]!, 100_000n, 2n),
        },
      ]);

      const beforeReserve = await countEvalAndSha();
      const reserveReqs = [
        ...orgs.slice(0, 7).flatMap((orgId, i) => [
          {
            organizationId: orgId,
            apiKeyId: keys[i]!,
            requestId: `multi-req-${i}-a`,
            maxEstAtoms: 500n,
            spendLimitAtoms: 50_000n,
            spendLimitWindow: "LIFETIME" as const,
            ...(i === 0 ? { memberUserId: userId } : {}),
          },
          {
            organizationId: orgId,
            apiKeyId: keys[i]!,
            requestId: `multi-req-${i}-b`,
            maxEstAtoms: 300n,
            spendLimitAtoms: 50_000n,
            spendLimitWindow: "LIFETIME" as const,
            ...(i === 0 ? { memberUserId: userId } : {}),
          },
        ]),
        {
          organizationId: orgs[7]!,
          requestId: "multi-req-lowbal",
          maxEstAtoms: 500n,
        },
        {
          organizationId: unhydratedOrg,
          requestId: "multi-req-miss",
          maxEstAtoms: 100n,
        },
        {
          organizationId: orgs[2]!,
          requestId: "multi-req-revoked",
          keyHash: revokedHash,
          maxEstAtoms: 100n,
        },
        {
          organizationId: orgs[0]!,
          requestId: "multi-req-0-a",
          maxEstAtoms: 100n,
        },
      ];
      const reserveResults = await Promise.all(reserveReqs.map((r) => qg.reserve(r)));
      expect((await countEvalAndSha()) - beforeReserve).toBe(1);

      for (let i = 0; i < 14; i++) expect(reserveResults[i]?.status).toBe("OK");
      expect(reserveResults[14]).toMatchObject({
        status: "REJECT",
        reason: "INSUFFICIENT_BALANCE",
      });
      expect(reserveResults[15]).toMatchObject({ status: "CACHE_MISS" });
      expect(reserveResults[16]).toMatchObject({ status: "REJECT", reason: "KEY_REVOKED" });
      expect(reserveResults[17]).toMatchObject({ status: "REJECT", reason: "DUPLICATE_REQUEST" });

      for (let i = 0; i < 7; i++) {
        const st = await qg.inspectOrgState(orgs[i]!);
        expect(st).toMatchObject({ holdsCount: 2, inflight: 2, reservedAtoms: 800n });
        const ks = await qg.inspectKeySpend(keys[i]!, "LIFETIME");
        expect(ks?.reservedAtoms).toBe(800n);
      }
      const memMid = await qg.inspectMemberAllocation(orgs[0]!, userId);
      expect(memMid?.reservedAtoms).toBe(800n);

      const beforeSync = await countEvalAndSha();
      const laneBatches = [[0, 1], [2, 3], [4, 5], [6]].map((indices) =>
        indices.flatMap((i) => {
          const orgSnap = makeOrgSnap(orgs[i]!, 99_600n, 3n);
          const keySnap = makeKeySnap(keys[i]!, "LIFETIME", 400n, 2n);
          const memberSnap =
            i === 0
              ? {
                  organizationId: orgs[0]!,
                  userId,
                  currency: "USD" as const,
                  allocatedAtoms: 10_000n,
                  spentAtoms: 400n,
                  allocationVersion: 2n,
                  expiresAtMs: 0,
                  revoked: false,
                }
              : undefined;
          return [
            {
              organizationId: orgs[i]!,
              requestId: `multi-req-${i}-a`,
              orgBalance: orgSnap,
              keySpend: keySnap,
              ...(memberSnap ? { memberAllocation: memberSnap } : {}),
            },
            {
              organizationId: orgs[i]!,
              requestId: `multi-req-${i}-b`,
              orgBalance: orgSnap,
              keySpend: keySnap,
              ...(memberSnap ? { memberAllocation: memberSnap } : {}),
            },
          ];
        }),
      );
      const syncing = laneBatches.map((batch) => qg.syncSettleBatch(batch));
      laneBatches[0]!.length = 0;
      const laneResults = await Promise.all(syncing);
      expect(laneResults.map((batch) => batch.length)).toEqual([4, 4, 4, 2]);
      expect((await countEvalAndSha()) - beforeSync).toBe(1);

      for (const batchRes of laneResults) {
        for (let j = 0; j < batchRes.length; j += 2) {
          expect(batchRes[j]).toMatchObject({
            released: true,
            orgUpdated: true,
            keyUpdated: true,
          });
          expect(batchRes[j + 1]).toMatchObject({
            released: true,
            orgUpdated: false,
            keyUpdated: false,
          });
        }
      }
      expect(laneResults[0]![0]?.memberUpdated).toBe(true);
      expect(laneResults[0]![1]?.memberUpdated).toBe(false);

      for (let i = 0; i < 7; i++) {
        expect(await qg.inspectOrgState(orgs[i]!)).toMatchObject({
          availAtoms: 99_600n,
          balanceVersion: 3n,
          reservedAtoms: 0n,
          holdsCount: 0,
          inflight: 0,
        });
        expect(await qg.inspectKeySpend(keys[i]!, "LIFETIME")).toMatchObject({
          spentAtoms: 400n,
          reservedAtoms: 0n,
          spendVersion: 2n,
        });
      }
      expect(await qg.inspectMemberAllocation(orgs[0]!, userId)).toMatchObject({
        spentAtoms: 400n,
        reservedAtoms: 0n,
        allocationVersion: 2n,
      });
    } finally {
      await qg.close();
    }
  });

  test("CHECKPOINT_BATCH fast-matches compact stream owner, supports legacy JSON order, and rejects sealed records", async () => {
    const prefix = "stg_ckpt_fast";
    const qg = createRedisQuotaGuard(redisUrl, { keyPrefix: prefix, defaultGwId: "gw-ckpt" });
    const journal = qg.settlementJournal!;
    const pendingKey = `${prefix}:settlements:pending`;
    const orgId = nextOrgId();
    const modelId = "00000000-0000-7000-8000-000000008888";
    const reqCompact = "01960000-0000-7000-8000-000000000001";
    const reqLegacy = "01960000-0000-7000-8000-000000000002";
    const ownerA = "01960000-0000-7000-8000-0000000000a1";
    const ownerB = "01960000-0000-7000-8000-0000000000b2";
    const baseItem = (requestId: string, id: string, cost: bigint) => ({
      id,
      requestId,
      createdAt: "2026-12-27T00:00:00.000Z",
      organizationId: orgId,
      modelId,
      operation: "chat" as const,
      status: "SETTLED" as const,
      customerCurrency: "USD" as const,
      customerCostAtoms: cost,
      pricingSnapshot: { rc: "card-1", sc: "sup-1" },
    });
    try {
      await qg.syncBalance(makeOrgSnap(orgId, 100_000n, 1n));
      await Promise.all([
        qg.reserve({ organizationId: orgId, requestId: reqCompact, maxEstAtoms: 500n }),
        qg.reserve({ organizationId: orgId, requestId: reqLegacy, maxEstAtoms: 500n }),
      ]);

      expect(
        await journal.writeStreams([{ item: baseItem(reqCompact, ownerA, 10n), final: false }], 10),
      ).toEqual([true]);
      const storedRaw = String(await rawRedis!.send("HGET", [pendingKey, reqCompact]));
      expect(storedRaw.startsWith(`{"stream":"${ownerA}",`)).toBe(true);

      expect(
        await journal.writeStreams(
          [
            { item: baseItem(reqCompact, ownerA, 20n), final: false },
            { item: baseItem(reqCompact, ownerB, 99n), final: false },
          ],
          20,
        ),
      ).toEqual([true, false]);

      expect(
        await journal.writeStreams([{ item: baseItem(reqCompact, ownerA, 30n), final: true }], 30),
      ).toEqual([true]);
      const finalRaw = String(await rawRedis!.send("HGET", [pendingKey, reqCompact]));
      expect(finalRaw.startsWith('{"recoverAfterMs":')).toBe(true);
      expect(
        await journal.writeStreams([{ item: baseItem(reqCompact, ownerA, 40n), final: false }], 40),
      ).toEqual([false]);

      await rawRedis!.send("HSET", [
        pendingKey,
        reqLegacy,
        JSON.stringify({ item: { requestId: reqLegacy }, stream: ownerA, recoverAfterMs: 0 }),
      ]);
      expect(
        await journal.writeStreams(
          [
            { item: baseItem(reqLegacy, ownerB, 99n), final: false },
            { item: baseItem(reqLegacy, ownerA, 50n), final: false },
          ],
          50,
        ),
      ).toEqual([false, true]);
    } finally {
      await journal.forget([reqCompact, reqLegacy]);
      await qg.releaseHold(orgId, reqCompact);
      await qg.releaseHold(orgId, reqLegacy);
      await qg.close();
    }
  });

  test("256 concurrent cross-org reserves execute in a single RESERVE_MULTI EVALSHA", async () => {
    const prefix = "stg_multi_256";
    const qg = createRedisQuotaGuard(redisUrl, { keyPrefix: prefix, defaultGwId: "gw-256" });
    try {
      const orgs = Array.from({ length: 16 }, () => nextOrgId());
      await Promise.all(orgs.map((orgId) => qg.syncBalance(makeOrgSnap(orgId, 1_000_000n, 1n))));
      await Promise.all([
        qg.reserve({ organizationId: orgs[0]!, requestId: "w256-0", maxEstAtoms: 1n }),
        qg.reserve({ organizationId: orgs[1]!, requestId: "w256-1", maxEstAtoms: 1n }),
      ]);
      await Promise.all([qg.releaseHold(orgs[0]!, "w256-0"), qg.releaseHold(orgs[1]!, "w256-1")]);

      const before = await countEvalAndSha();
      const results = await Promise.all(
        Array.from({ length: 256 }, (_, i) =>
          qg.reserve({
            organizationId: orgs[i % orgs.length]!,
            requestId: `burst-256-${i}`,
            maxEstAtoms: 100n,
          }),
        ),
      );
      expect((await countEvalAndSha()) - before).toBe(1);
      expect(results.every((r) => r.status === "OK")).toBe(true);

      for (const orgId of orgs) {
        const st = await qg.inspectOrgState(orgId);
        expect(st).toMatchObject({ holdsCount: 16, inflight: 16, reservedAtoms: 1_600n });
      }
      await qg.syncSettleBatch(
        Array.from({ length: 256 }, (_, i) => ({
          organizationId: orgs[i % orgs.length]!,
          requestId: `burst-256-${i}`,
          orgBalance: makeOrgSnap(orgs[i % orgs.length]!, 999_000n, 2n),
        })),
      );
    } finally {
      await qg.close();
    }
  });

  test("property: concurrent reservations split across adjacent event-loop turns share one Redis operation", async () => {
    for (const [first, last] of [
      [2, 1],
      [8, 42],
      [31, 19],
      [128, 128],
    ] as const) {
      const batches: number[] = [];
      const client = {
        connected: true,
        async send(command: string, args: readonly (string | number)[]) {
          if (command !== "EVALSHA" || args[0] !== BILLING_LUA_SCRIPTS.RESERVE_BATCH.sha1)
            throw new Error("Unexpected Redis operation");
          const count = Number(args[9]);
          batches.push(count);
          return Array.from({ length: count }, (_, i) =>
            i % 2 === 0
              ? ["OK", "", "1700000000000", "1", "1", "", "0"]
              : ["REJECT", "INSUFFICIENT_BALANCE", "1700000000000", "1", "1"],
          );
        },
      } as unknown as RedisClient;
      const guard = createRedisQuotaGuard(client);
      const organizationId = nextOrgId();
      const reserve = (n: number, offset: number) =>
        Array.from({ length: n }, (_, i) =>
          guard.reserve({
            organizationId,
            requestId: "r-" + (i + offset),
            maxEstAtoms: 1n,
          }),
        );
      try {
        const head = reserve(first, 0);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const results = await Promise.all([...head, ...reserve(last, first)]);
        expect(batches, `${first}+${last}`).toEqual([first + last]);
        expect(results.map((r) => r.status)).toEqual(
          Array.from({ length: first + last }, (_, i) => (i % 2 === 0 ? "OK" : "REJECT")),
        );
      } finally {
        await guard.close();
      }
    }
  });

  test("in-flight backpressure coalesces staggered reserves and syncSettleBatch calls and close rejects queued items cleanly", async () => {
    const orgA = nextOrgId();
    const orgB = nextOrgId();
    const gates: { sha: string; args: readonly (string | number)[]; release: () => void }[] = [];
    const fakeClient = {
      connected: true,
      connect: async () => undefined,
      close: () => undefined,
      send: (cmd: string, args: readonly (string | number)[]) => {
        if (cmd !== "EVALSHA" && cmd !== "EVAL") return Promise.resolve(null);
        const sha = cmd === "EVAL" ? Bun.SHA1.hash(String(args[0]), "hex") : String(args[0]);
        const deferred = Promise.withResolvers<unknown>();
        gates.push({
          sha,
          args,
          release: () => {
            if (sha === BILLING_LUA_SCRIPTS.RESERVE_BATCH.sha1) {
              const count = Number(args[9]);
              deferred.resolve(
                Array.from({ length: count }, () => ["OK", "", "1700000000000", "1", "1", "", "0"]),
              );
            } else if (sha === BILLING_LUA_SCRIPTS.RESERVE_MULTI.sha1) {
              const orgCount = Number(args[5]);
              let pos = 6;
              let total = 0;
              for (let g = 0; g < orgCount; g++) {
                const count = Number(args[pos + 1]);
                total += count;
                pos += 2 + count * 28;
              }
              deferred.resolve(
                Array.from({ length: total }, () => ["OK", "", "1700000000000", "1", "1", "", "0"]),
              );
            } else if (sha === BILLING_LUA_SCRIPTS.SYNC_SETTLE.sha1) {
              deferred.resolve([1, 1, 0]);
            } else if (sha === BILLING_LUA_SCRIPTS.SYNC_SETTLE_BATCH.sha1) {
              const reqCount = Number(args[13]);
              deferred.resolve(["0", "0", Array.from({ length: reqCount }, () => 1), [], [], []]);
            } else if (sha === BILLING_LUA_SCRIPTS.SYNC_SETTLE_MULTI.sha1) {
              const orgCount = Number(args[4]);
              let pos = 5;
              const out: unknown[] = [];
              for (let g = 0; g < orgCount; g++) {
                const reqCount = Number(args[pos + 6]);
                out.push(["0", "0", Array.from({ length: reqCount }, () => 1), [], [], []]);
                pos += 7 + reqCount * 2;
                const keyN = Number(args[pos]);
                pos += 1 + keyN * 5;
                const memN = Number(args[pos]);
                pos += 1 + memN * 6;
              }
              deferred.resolve(out);
            } else {
              deferred.resolve(null);
            }
          },
        });
        return deferred.promise;
      },
    } as unknown as RedisClient;

    const qg = createRedisQuotaGuard(fakeClient, { keyPrefix: "stg_bp" });
    const nextTick = () => new Promise<void>((r) => setImmediate(r));

    const r1 = qg.reserve({ organizationId: orgA, requestId: "bp-r1", maxEstAtoms: 10n });
    await nextTick();
    expect(gates).toHaveLength(1);

    const r2 = qg.reserve({ organizationId: orgA, requestId: "bp-r2", maxEstAtoms: 10n });
    await nextTick();
    const r3 = qg.reserve({ organizationId: orgB, requestId: "bp-r3", maxEstAtoms: 10n });
    await nextTick();
    expect(gates).toHaveLength(1);

    gates[0]!.release();
    expect((await r1).status).toBe("OK");
    expect(gates).toHaveLength(2);
    expect(gates[1]!.sha).toBe(BILLING_LUA_SCRIPTS.RESERVE_MULTI.sha1);
    gates[1]!.release();
    expect((await Promise.all([r2, r3])).every((r) => r.status === "OK")).toBe(true);

    const snapA = makeOrgSnap(orgA, 900n, 2n);
    const snapB = makeOrgSnap(orgB, 900n, 2n);
    const s1 = qg.syncSettleBatch([
      { organizationId: orgA, requestId: "bp-r1", orgBalance: snapA },
    ]);
    await nextTick();
    expect(gates).toHaveLength(3);

    const s2 = qg.syncSettleBatch([
      { organizationId: orgA, requestId: "bp-r2", orgBalance: snapA },
    ]);
    await nextTick();
    const s3 = qg.syncSettleBatch([
      { organizationId: orgB, requestId: "bp-r3", orgBalance: snapB },
    ]);
    await nextTick();
    expect(gates).toHaveLength(3);

    gates[2]!.release();
    expect((await s1)[0]?.released).toBe(true);
    expect(gates).toHaveLength(4);
    expect(gates[3]!.sha).toBe(BILLING_LUA_SCRIPTS.SYNC_SETTLE_MULTI.sha1);
    gates[3]!.release();
    const [s2Res, s3Res] = await Promise.all([s2, s3]);
    expect(s2Res[0]?.released).toBe(true);
    expect(s3Res[0]?.released).toBe(true);

    const inflightRes = qg.reserve({ organizationId: orgA, requestId: "bp-r4", maxEstAtoms: 10n });
    const inflightSync = qg.syncSettleBatch([
      { organizationId: orgA, requestId: "bp-r4", orgBalance: snapA },
    ]);
    await nextTick();
    expect(gates).toHaveLength(6);

    const queuedRes = qg.reserve({ organizationId: orgB, requestId: "bp-r5", maxEstAtoms: 10n });
    const queuedSync = qg.syncSettleBatch([
      { organizationId: orgB, requestId: "bp-r5", orgBalance: snapB },
    ]);
    await qg.close();

    await expect(queuedRes).rejects.toMatchObject({ code: "QUOTA_UNAVAILABLE" });
    await expect(queuedSync).rejects.toMatchObject({ code: "QUOTA_UNAVAILABLE" });

    gates[4]!.release();
    gates[5]!.release();
    await Promise.allSettled([inflightRes, inflightSync]);
    await Bun.sleep(5);
    expect(gates).toHaveLength(6);
  });

  test("RECORD_FINAL_BATCH atomically journals, releases 4-dim concurrency and 2-phase TPM, pins exact cost with weight=0, is idempotent, and never resurrects settled holds", async () => {
    const prefix = "stg_rec_final";
    const qg = createRedisQuotaGuard(redisUrl, { keyPrefix: prefix, defaultGwId: "gw-rf" });
    const journal = qg.settlementJournal!;
    const orgId = nextOrgId();
    const apiKeyId = "01960000-0000-7000-8000-00000000aa01";
    const memberUserId = "01960000-0000-7000-8000-00000000bb01";
    const modelId = "01960000-0000-7000-8000-00000000cc01";
    const reqPaid = "01960000-0000-7000-8000-00000000dd01";
    const reqFree = "01960000-0000-7000-8000-00000000dd02";
    const reqSettled = "01960000-0000-7000-8000-00000000dd03";
    const nowMs = Date.now();
    const bucket = Math.floor(nowMs / 60_000);
    const makeItem = (requestId: string, customerCostAtoms: bigint, outputTokens: bigint) => ({
      id: requestId,
      requestId,
      createdAt: "2026-12-28T00:00:00.000Z",
      organizationId: orgId,
      apiKeyId,
      spendWindowKey: "LIFETIME",
      memberUserId,
      modelId,
      operation: "chat" as const,
      status: "SETTLED" as const,
      customerCurrency: "USD" as const,
      customerCostAtoms,
      inputTokens: 100n,
      outputTokens,
    });
    try {
      await qg.syncBalance(makeOrgSnap(orgId, 10_000n, 1n));
      await qg.hydrateKey({
        apiKeyId,
        organizationId: orgId,
        windowKey: "LIFETIME",
        currency: "USD",
        spentAtoms: 0n,
        spendVersion: 1n,
      });
      await qg.syncMemberAllocation({
        organizationId: orgId,
        userId: memberUserId,
        currency: "USD",
        allocatedAtoms: 10_000n,
        spentAtoms: 0n,
        allocationVersion: 1n,
        expiresAtMs: 0,
        revoked: false,
      });

      const reserveOpts = {
        organizationId: orgId,
        apiKeyId,
        memberUserId,
        modelId,
        maxEstAtoms: 1_000n,
        spendLimitAtoms: 10_000n,
        spendLimitWindow: "LIFETIME" as const,
        orgMaxConcurrency: 10,
        keyMaxConcurrency: 10,
        orgModelMaxConcurrency: 10,
        keyModelMaxConcurrency: 10,
        orgTpmLimit: 100_000n,
        tpmLimit: 100_000n,
        orgModelTpmLimit: 100_000n,
        keyModelTpmLimit: 100_000n,
        estTokens: 2_000n,
      };
      const [rPaid, rFree, rSettled] = await Promise.all([
        qg.reserve({ ...reserveOpts, requestId: reqPaid }),
        qg.reserve({ ...reserveOpts, requestId: reqFree }),
        qg.reserve({ ...reserveOpts, requestId: reqSettled }),
      ]);
      expect([rPaid.status, rFree.status, rSettled.status]).toEqual(["OK", "OK", "OK"]);

      await qg.syncSettleBatch([
        {
          organizationId: orgId,
          requestId: reqSettled,
          orgBalance: makeOrgSnap(orgId, 9_800n, 2n),
          actualTokens: 150n,
        },
      ]);

      const paidItem = makeItem(reqPaid, 300n, 50n);
      const freeItem = makeItem(reqFree, 0n, 20n);
      const settledItem = makeItem(reqSettled, 200n, 50n);
      await journal.record([paidItem, freeItem, settledItem], Date.now() + 30_000);

      expect(await qg.inspectOrgState(orgId)).toMatchObject({
        reservedAtoms: 300n,
        inflight: 0,
        holdsCount: 1,
      });
      expect(await qg.inspectKeySpend(apiKeyId, "LIFETIME")).toMatchObject({
        reservedAtoms: 300n,
      });
      expect(await qg.inspectMemberAllocation(orgId, memberUserId)).toMatchObject({
        reservedAtoms: 300n,
      });
      expect(Number((await rawRedis!.send("GET", [`${prefix}:conc:key:${apiKeyId}`])) ?? "0")).toBe(
        0,
      );
      expect(
        Number((await rawRedis!.send("GET", [`${prefix}:conc:om:${orgId}:${modelId}`])) ?? "0"),
      ).toBe(0);
      expect(
        Number((await rawRedis!.send("GET", [`${prefix}:conc:km:${apiKeyId}:${modelId}`])) ?? "0"),
      ).toBe(0);
      const tpmKey = `${prefix}:rl:tpm:${apiKeyId}:${bucket}`;
      expect(Number((await rawRedis!.send("GET", [tpmKey])) ?? "0")).toBe(420);

      await journal.record([paidItem], Date.now() + 60_000);
      await journal.finalizeHolds?.([paidItem], Date.now() + 90_000);
      expect(await qg.inspectOrgState(orgId)).toMatchObject({
        reservedAtoms: 300n,
        inflight: 0,
        holdsCount: 1,
      });
      expect(Number((await rawRedis!.send("GET", [tpmKey])) ?? "0")).toBe(420);

      await qg.syncSettleBatch([
        {
          organizationId: orgId,
          requestId: reqPaid,
          orgBalance: makeOrgSnap(orgId, 9_500n, 3n),
          actualTokens: 150n,
        },
      ]);
      expect(await qg.inspectOrgState(orgId)).toMatchObject({
        reservedAtoms: 0n,
        inflight: 0,
        holdsCount: 0,
      });
      expect(await qg.inspectKeySpend(apiKeyId, "LIFETIME")).toMatchObject({
        reservedAtoms: 0n,
      });
      expect(await qg.inspectMemberAllocation(orgId, memberUserId)).toMatchObject({
        reservedAtoms: 0n,
      });
      expect(Number((await rawRedis!.send("GET", [tpmKey])) ?? "0")).toBe(420);
    } finally {
      await journal.forget([reqPaid, reqFree, reqSettled]);
      await qg.close();
    }
  });
});
