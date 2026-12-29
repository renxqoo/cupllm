import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RedisClient } from "bun";
import {
  type QuotaGuard,
  createMemoryQuotaGuard,
  createRedisEdgeIpGuard,
  createRedisQuotaGuard,
} from "../index.ts";
import { startTestRedis, type TestRedis, waitFor, makeOrgSnap } from "./redis-fixture.ts";

let redis: TestRedis | null = null;
let redisUrl = "";
let rawRedis: RedisClient | null = null;
let orgSeq = 3000;

function nextOrgId(): string {
  orgSeq += 1;
  return `00000000-0000-7000-8000-${String(orgSeq).padStart(12, "0")}`;
}

type MockSubClient = {
  connected: boolean;
  closed: boolean;
  subscribeCalls: number;
  listeners: { channels: string[]; cb: (msg: string, ch: string) => void }[];
  onclose: (() => void) | null;
  connect: () => Promise<void>;
  subscribe: (channels: string | string[], cb: (msg: string, ch: string) => void) => Promise<void>;
  close: () => void;
  emit: (channel: string, message: string) => void;
};

function createMockSubClient(): MockSubClient {
  const client: MockSubClient = {
    connected: false,
    closed: false,
    subscribeCalls: 0,
    listeners: [],
    onclose: null,
    async connect() {
      client.connected = true;
    },
    async subscribe(channels, cb) {
      client.subscribeCalls += 1;
      client.listeners.push({
        channels: Array.isArray(channels) ? channels : [channels],
        cb,
      });
    },
    close() {
      client.closed = true;
      client.connected = false;
    },
    emit(channel, message) {
      if (client.closed) return;
      for (const l of client.listeners) {
        if (l.channels.includes(channel)) l.cb(message, channel);
      }
    },
  };
  return client;
}

beforeAll(async () => {
  redis = await startTestRedis();
  redisUrl = redis.url;
  rawRedis = redis.client;
});

afterAll(async () => {
  await redis?.stop();
});

describe("Redis holds, minBalance, and EdgeIpGuard regressions", () => {
  test("P0-2: topUpHold with spendLimitAtoms against an unbound hold rejects with KEY_UNHYDRATED in real Redis", async () => {
    const prefix = "stg_m3b_ksl";
    const qg = createRedisQuotaGuard(redisUrl, {
      keyPrefix: prefix,
      defaultGwId: "gw-ksl",
    });
    try {
      const orgId = nextOrgId();
      await qg.syncBalance(makeOrgSnap(orgId, 10_000_000n, 1n));

      const warmIds = Array.from({ length: 4 }, (_, i) => `ksl-w-${i}`);
      for (const requestId of warmIds) {
        const r = await qg.reserve({ organizationId: orgId, requestId, maxEstAtoms: 100n });
        expect(r.status).toBe("OK");
      }
      await qg.syncSettleBatch(
        warmIds.map((requestId) => ({
          organizationId: orgId,
          requestId,
          orgBalance: makeOrgSnap(orgId, 9_999_000n, 2n),
          actualCostAtoms: 10n,
        })),
      );

      const escRes = await qg.reserve({
        organizationId: orgId,
        requestId: "ksl-esc-unbound",
        maxEstAtoms: 100n,
      });
      expect(escRes.status).toBe("OK");
      expect((await qg.inspectOrgState(orgId))?.holdsCount).toBe(1);

      const rejected = await qg.topUpHold(orgId, "ksl-esc-unbound", 50n, {
        spendLimitAtoms: 200n,
      });
      expect(rejected).toEqual({ status: "REJECT", reason: "KEY_UNHYDRATED" });
      await qg.releaseHold(orgId, "ksl-esc-unbound");

      const mem = createMemoryQuotaGuard();
      await mem.syncBalance(makeOrgSnap(orgId, 10_000n, 1n));
      expect(
        (await mem.reserve({ organizationId: orgId, requestId: "mem-unbound", maxEstAtoms: 100n }))
          .status,
      ).toBe("OK");
      expect(await mem.topUpHold(orgId, "mem-unbound", 50n, { spendLimitAtoms: 200n })).toEqual({
        status: "REJECT",
        reason: "KEY_UNHYDRATED",
      });
    } finally {
      await qg.close();
    }
  });

  test("P1-4: minBalanceAtoms pre-hold invariant av - res >= max(mbal, amount) is consistent across single and batched reservations, TOP_UP_HOLD, and MemoryQuotaGuard", async () => {
    const prefix = "stg_m3b_mbal";
    const directQg = createRedisQuotaGuard(redisUrl, {
      keyPrefix: prefix,
      defaultGwId: "gw-mb",
    });
    const memQg = createMemoryQuotaGuard();
    try {
      const checkGuard = async (qg: QuotaGuard, tag: string) => {
        const orgId = nextOrgId();
        await qg.syncBalance(makeOrgSnap(orgId, 500n, 1n));

        const r1 = await qg.reserve({
          organizationId: orgId,
          requestId: `${tag}-h1`,
          maxEstAtoms: 100n,
          minBalanceAtoms: 100n,
        });
        expect(r1.status).toBe("OK");

        expect(await qg.topUpHold(orgId, `${tag}-h1`, 50n, { minBalanceAtoms: 450n })).toEqual({
          status: "REJECT",
          reason: "INSUFFICIENT_BALANCE",
        });
        expect(await qg.topUpHold(orgId, `${tag}-h1`, 401n, { minBalanceAtoms: 100n })).toEqual({
          status: "REJECT",
          reason: "INSUFFICIENT_BALANCE",
        });
        expect(await qg.topUpHold(orgId, `${tag}-h1`, 350n, { minBalanceAtoms: 100n })).toEqual({
          status: "OK",
          newHoldAtoms: 450n,
        });

        await qg.releaseHold(orgId, `${tag}-h1`);

        const batchRes = await Promise.all([
          qg.reserve({
            organizationId: orgId,
            requestId: `${tag}-b1`,
            maxEstAtoms: 100n,
            minBalanceAtoms: 100n,
          }),
          qg.reserve({
            organizationId: orgId,
            requestId: `${tag}-b2`,
            maxEstAtoms: 350n,
            minBalanceAtoms: 100n,
          }),
        ]);
        expect(batchRes[0]?.status).toBe("OK");
        expect(batchRes[1]?.status).toBe("OK");
        await qg.releaseHold(orgId, `${tag}-b1`);
        await qg.releaseHold(orgId, `${tag}-b2`);
      };

      await checkGuard(directQg, "redis");
      await checkGuard(memQg, "mem");

      const escQg = createRedisQuotaGuard(redisUrl, {
        keyPrefix: `${prefix}_esc`,
        defaultGwId: "gw-mb-esc",
      });
      try {
        const orgId = nextOrgId();
        await escQg.syncBalance(makeOrgSnap(orgId, 100_000n, 1n));
        const warmIds = Array.from({ length: 4 }, (_, i) => `mbw-${i}`);
        for (const requestId of warmIds) {
          expect(
            (await escQg.reserve({ organizationId: orgId, requestId, maxEstAtoms: 10n })).status,
          ).toBe("OK");
        }
        await escQg.syncSettleBatch(
          warmIds.map((requestId) => ({
            organizationId: orgId,
            requestId,
            orgBalance: makeOrgSnap(orgId, 50_000n, 2n),
            actualCostAtoms: 10n,
          })),
        );
        const hEsc = await escQg.reserve({
          organizationId: orgId,
          requestId: "mb-esc-1",
          maxEstAtoms: 10n,
        });
        expect(hEsc.status).toBe("OK");
        const st = await escQg.inspectOrgState(orgId);
        const unreserved = st!.availAtoms - st!.reservedAtoms;

        expect(
          await escQg.topUpHold(orgId, "mb-esc-1", 10_000n, {
            minBalanceAtoms: unreserved + 1n,
          }),
        ).toEqual({ status: "REJECT", reason: "INSUFFICIENT_BALANCE" });

        expect(
          await escQg.topUpHold(orgId, "mb-esc-1", unreserved - 1_000n, {
            minBalanceAtoms: 2_000n,
          }),
        ).toEqual({ status: "OK", newHoldAtoms: 10n + unreserved - 1_000n });

        await escQg.releaseHold(orgId, "mb-esc-1");
      } finally {
        await escQg.close();
      }
    } finally {
      await directQg.close();
      await memQg.close();
    }
  });

  test("P1-5: createRedisEdgeIpGuard hydrates all blocked IPs via ZSET without SCAN drops and avoids duplicate listeners across reconnects", async () => {
    const prefix = "stg_m3b_edge";
    const guardA = createRedisEdgeIpGuard(redisUrl, { keyPrefix: prefix });
    const guardB = createRedisEdgeIpGuard(redisUrl, { keyPrefix: prefix });
    try {
      for (let i = 0; i < 60; i++) {
        await rawRedis!.send("SET", [`${prefix}:noise:${i}`, "1", "EX", 60]);
      }
      const blockedIps = ["203.0.113.1", "203.0.113.2", "203.0.113.3", "203.0.113.4"];
      for (const ip of blockedIps) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const rec = await guardA.recordAuthFailure(ip, { failLimit: 2, blockSec: 60 });
          expect(rec.blocked).toBe(attempt === 1);
        }
      }

      const zcard = Number(await rawRedis!.send("ZCARD", [`${prefix}:edge:authblocks`]));
      expect(zcard).toBe(blockedIps.length);

      await guardB.checkBeforeAuth("203.0.113.250", { ipRpmLimit: 0 });
      await waitFor(async () => {
        const numsub = (await rawRedis!.send("PUBSUB", [
          "NUMSUB",
          `${prefix}:edge:blocked`,
        ])) as unknown[];
        return Number(numsub[1] ?? 0) >= 1 ? true : null;
      }, 2_000);
      await Bun.sleep(50);

      for (const ip of blockedIps) {
        const chk = await guardB.checkBeforeAuth(ip, { ipRpmLimit: 0 });
        expect(chk.allowed).toBe(false);
        if (!chk.allowed) expect(chk.reason).toBe("ip_auth_blocked");
      }
    } finally {
      await guardA.close();
      await guardB.close();
    }

    const subClients: MockSubClient[] = [];
    const commands: string[] = [];
    const fakeMain = {
      connected: true,
      connect: async () => undefined,
      close: () => undefined,
      send: async (cmd: string) => {
        commands.push(cmd);
        if (cmd === "TIME") return [String(Math.floor(Date.now() / 1000)), "0"];
        if (cmd === "ZRANGEBYSCORE") return ["198.51.100.77", String(Date.now() + 30_000)];
        if (cmd === "PTTL") return -2;
        return null;
      },
    } as unknown as RedisClient;

    const reconnectGuard = createRedisEdgeIpGuard(fakeMain, {
      keyPrefix: "stg_edge_rc",
      duplicateSubClient: async () => {
        const c = createMockSubClient();
        subClients.push(c);
        return c as unknown as RedisClient;
      },
    });
    try {
      for (let cycle = 0; cycle < 3; cycle++) {
        await reconnectGuard.checkBeforeAuth("198.51.100.1", { ipRpmLimit: 0 });
        await Bun.sleep(10);
        if (cycle < 2) {
          const active = subClients[cycle]!;
          active.onclose?.();
          expect(active.closed).toBe(true);
        }
      }
      expect(subClients).toHaveLength(3);
      expect(subClients.every((c) => c.subscribeCalls === 1)).toBe(true);
      expect(commands).not.toContain("SCAN");
      expect(commands).toContain("ZRANGEBYSCORE");

      const hydrated = await reconnectGuard.checkBeforeAuth("198.51.100.77", { ipRpmLimit: 0 });
      expect(hydrated.allowed).toBe(false);
    } finally {
      await reconnectGuard.close();
    }
  });
});
