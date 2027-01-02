import { describe, expect, test } from "bun:test";
import type { RedisClient, SQL } from "bun";
import type { ExistingTransactionRow } from "../wallet-tx-primitives.ts";
import {
  adminAdjustWallet,
  createRedisEdgeIpGuard,
  creditTopup,
  grantCredit,
  revokeWalletGrant,
} from "../index.ts";
import { createChargeColumnArrays, pushChargeColumnRow } from "../settlement-charges-sql.ts";

describe("billing boundary and exception security regressions", () => {
  test("symptom BV-10: EdgeIpGuard marks localCacheIncomplete above 50000 blocked IPs and falls back to Redis PTTL instead of unblocking evicted IPs", async () => {
    const hydrated = Promise.withResolvers<void>();
    const remaining = new Map([
      ["198.51.100.1", 60_000],
      ["198.51.100.2", 1],
      ["198.51.100.3", -2],
    ]);
    const pttlLookups: string[] = [];
    const subListeners: ((msg: string, ch: string) => void)[] = [];
    const mockMain = {
      connected: true,
      async connect() {},
      close() {},
      async send(cmd: string, args: string[]) {
        if (cmd === "TIME") return [String(Math.floor(Date.now() / 1000)), "0"];
        if (cmd === "ZRANGEBYSCORE") {
          setImmediate(hydrated.resolve);
          return [];
        }
        if (cmd === "PTTL") {
          pttlLookups.push(args[0]!);
          return remaining.get(args[0]!.split(":").at(-1)!) ?? -2;
        }
        return ["OK", "", "0", "0", "0", "0"];
      },
    } as unknown as RedisClient;
    const mockSubState = {
      connected: false,
      onclose: null as (() => void) | null,
      async connect() {
        mockSubState.connected = true;
      },
      async subscribe(_channels: string | string[], cb: (msg: string, ch: string) => void) {
        subListeners.push(cb);
      },
      close() {
        mockSubState.connected = false;
      },
    };
    const mockSub = mockSubState as unknown as RedisClient;

    const guard = createRedisEdgeIpGuard(mockMain, {
      keyPrefix: "stg_bv10",
      duplicateSubClient: async () => mockSub,
    });
    try {
      await guard.checkBeforeAuth("198.51.100.99", { ipRpmLimit: 0 });
      await hydrated.promise;
      expect(subListeners.length).toBe(1);
      pttlLookups.length = 0;
      expect(await guard.checkBeforeAuth("198.51.100.98", { ipRpmLimit: 0 })).toMatchObject({
        allowed: true,
      });
      expect(pttlLookups).toHaveLength(0);
      const emit = subListeners[0]!;
      for (const ip of remaining.keys()) emit(ip + "|60000", "stg_bv10:edge:blocked");
      for (let i = 0; i < 50_005; i++) {
        emit(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}|60000`, "stg_bv10:edge:blocked");
      }

      for (const [ip, ttl] of remaining) {
        const result = await guard.checkBeforeAuth(ip, { ipRpmLimit: 0 });
        expect(result, ip).toMatchObject(
          ttl > 0
            ? { allowed: false, reason: "ip_auth_blocked", retryAfterMs: ttl }
            : { allowed: true },
        );
        expect(
          pttlLookups.some((key) => key.endsWith(":" + ip)),
          ip,
        ).toBe(true);
      }
    } finally {
      await guard.close();
    }
  });

  test("symptom EB-08: EdgeIpGuard enforces local RPM and auth-failure fallback limits during Redis outage instead of failing wide open", async () => {
    const failingMain = {
      connected: true,
      async connect() {
        throw new Error("ECONNREFUSED");
      },
      close() {},
      async send() {
        throw new Error("ECONNREFUSED");
      },
    } as unknown as RedisClient;

    const guard = createRedisEdgeIpGuard(failingMain, { keyPrefix: "stg_eb08" });
    try {
      const now = 1_800_000_000_000;
      for (const limit of [1, 2, 5, 11]) {
        const ip = `203.0.113.${limit}`;
        const authIp = `198.51.100.${limit}`;
        for (let n = 1; n <= limit; n++) {
          expect((await guard.checkBeforeAuth(ip, { ipRpmLimit: limit, nowMs: now })).allowed).toBe(
            true,
          );
          const failure = await guard.recordAuthFailure(authIp, {
            failLimit: limit,
            blockSec: 60,
            nowMs: now,
          });
          expect(failure.blocked).toBe(n === limit);
        }
        expect(await guard.checkBeforeAuth(ip, { ipRpmLimit: limit, nowMs: now })).toMatchObject({
          allowed: false,
          reason: "ip_rate_limit_exceeded",
        });
        expect(
          await guard.checkBeforeAuth(authIp, { ipRpmLimit: 0, nowMs: now + 1000 }),
        ).toMatchObject({ allowed: false, reason: "ip_auth_blocked" });
        for (const address of [ip, authIp])
          expect(
            (await guard.checkBeforeAuth(address, { ipRpmLimit: limit, nowMs: now + 60_001 }))
              .allowed,
          ).toBe(true);
      }
    } finally {
      await guard.close();
    }
  });

  test("EB-03 settlement text stays well formed when a UTF-16 pair crosses the column limit", () => {
    const cols = createChargeColumnArrays();
    const cases = [
      ["\0", ""],
      ["\0\uDC00", "�"],
      ["\0\uD800", "�"],
      ["商\0💡", "商💡"],
    ] as const;
    const append = (errorCode: string, responseId: string) =>
      pushChargeColumnRow(cols, {
        chargeId: "01960000-0000-7000-8000-000000000001",
        subDeducted: 0n,
        grantDeducted: 0n,
        cashDeducted: 100n,
        supplierCurrency: "USD",
        supplierCostAtoms: 50n,
        supplierCostUsdAtoms: 50n,
        pricingSnapshotId: null,
        item: {
          createdAt: "2026-12-24T00:00:00.000Z",
          requestId: "req-1",
          organizationId: "01960000-0000-7000-8000-000000000002",
          apiKeyId: "01960000-0000-7000-8000-000000000003",
          modelId: "gpt-5",
          channelId: "01960000-0000-7000-8000-000000000004",
          channelKeyId: "01960000-0000-7000-8000-000000000005",
          operation: "chat",
          status: "SETTLED",
          customerCurrency: "USD",
          customerCostAtoms: 100n,
          supplierCostAtoms: 50n,
          inputTokens: 10n,
          outputTokens: 5n,
          errorCode,
          responseId,
          latencyMs: 12,
        },
      });

    for (const [raw, clean] of cases) {
      append("err" + raw + "_bad", "resp" + raw + "_id");
      expect(cols.errorCode.at(-1)).toBe("err" + clean + "_bad");
      expect(cols.responseId.at(-1)).toBe("resp" + clean + "_id");
    }
    for (const [room, suffix] of [
      [0, ""],
      [1, "�"],
      [2, "💡"],
    ] as const) {
      const err = "e".repeat(128 - room);
      const id = "r".repeat(256 - room);
      append(err + "\0💡", id + "\0💡");
      expect(cols.errorCode.at(-1)).toBe(err + suffix);
      expect(cols.responseId.at(-1)).toBe(id + suffix);
    }
  });

  describe("EB-13(3) wallet replays distinguish matching and conflicting parameters", () => {
    const organizationId = "01960000-0000-7000-8000-0000000000a1";
    const grantId = "01960000-0000-7000-8000-0000000000b1";
    const conflict = { code: "IDEMPOTENCY_KEY_CONFLICT", httpStatus: 409 };
    const original: ExistingTransactionRow = {
      id: "tx-1",
      organization_id: organizationId,
      kind: "ADMIN_ADJUST",
      cash_delta_atoms: "500",
      grant_delta_atoms: "0",
      grant_breakdown: [],
      subscription_id: null,
      reference_type: "admin_adjust",
      reference_id: "reason",
    };

    function replayDb(existing: ExistingTransactionRow): SQL {
      const query = async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        if (sql.includes("FROM public.wallet_transactions")) return [existing];
        if (sql.includes("FROM public.wallets")) {
          return [
            {
              organization_id: organizationId,
              currency: "USD",
              cash_atoms: "1000",
              grant_atoms: "0",
              sub_atoms: "0",
              balance_version: "2",
              frozen_debt: false,
              hydrated_as_of_ms: "1800000000000",
              next_expiry_ms: "0",
            },
          ];
        }
        throw new Error("Unexpected statement during replay: " + sql);
      };
      return Object.assign(query, {
        array: (values: unknown) => values,
        begin: (_isolation: string, run: (tx: typeof query) => Promise<unknown>) => run(query),
      }) as unknown as SQL;
    }

    test("a cash adjustment replay only accepts the original signed amount", async () => {
      const db = replayDb(original);
      const replay = (cashDeltaAtoms: bigint) =>
        adminAdjustWallet(db, null, {
          organizationId,
          cashDeltaAtoms,
          idempotencyKey: "adj-key-1",
          reason: "reason",
        });
      expect(await replay(500n)).toMatchObject({ applied: false, transactionId: "tx-1" });
      for (const amount of [-500n, 1n, 499n, 501n, 999n])
        await expect(replay(amount), String(amount)).rejects.toMatchObject(conflict);
    });

    test.each([0n, 37n])(
      "a top-up replay preserves the cash and %s bonus separately",
      async (bonus) => {
        const db = replayDb({
          ...original,
          kind: "TOPUP",
          grant_delta_atoms: String(bonus),
          grant_breakdown: bonus ? [{ grant_id: grantId, delta_atoms: String(bonus) }] : [],
          reference_type: "topup",
          reference_id: null,
        });
        const replay = (cashAtoms: bigint, bonusAtoms?: bigint) =>
          creditTopup(db, null, {
            organizationId,
            cashAtoms,
            bonusAtoms,
            idempotencyKey: "topup-key-1",
          });
        expect(await replay(500n, bonus || undefined)).toMatchObject({
          applied: false,
          transactionId: "tx-1",
          bonusGrantId: bonus ? grantId : null,
        });
        for (const [cash, grant] of [
          [499n, bonus],
          [500n, bonus + 1n],
          [499n, bonus + 1n],
        ] as const)
          await expect(replay(cash, grant), String(cash) + "/" + grant).rejects.toMatchObject(
            conflict,
          );
      },
    );

    test("a credit replay only accepts the original grant amount and kind", async () => {
      const db = replayDb({
        ...original,
        kind: "GRANT_CREDIT",
        cash_delta_atoms: "0",
        grant_delta_atoms: "500",
        grant_breakdown: [{ grant_id: grantId, delta_atoms: "500" }],
        reference_type: "admin_grant",
        reference_id: null,
      });
      const replay = (amountAtoms: bigint, source: "ADMIN_GRANT" | "REDEEM_CODE" = "ADMIN_GRANT") =>
        grantCredit(db, null, {
          organizationId,
          amountAtoms,
          source,
          idempotencyKey: "grant-key-1",
        });
      expect(await replay(500n)).toMatchObject({ applied: false, transactionId: "tx-1", grantId });
      for (const amount of [1n, 499n, 501n, 999n])
        await expect(replay(amount), String(amount)).rejects.toMatchObject(conflict);
      await expect(replay(500n, "REDEEM_CODE")).rejects.toMatchObject(conflict);
    });

    test("an admin revocation replay must match the grant, reference type and transaction kind", async () => {
      const revoked: ExistingTransactionRow = {
        ...original,
        kind: "GRANT_EXPIRE",
        cash_delta_atoms: "0",
        grant_delta_atoms: "-500",
        grant_breakdown: [{ grant_id: grantId, delta_atoms: "-500" }],
        reference_type: "admin_grant_revoke",
        reference_id: grantId,
      };
      const replay = (existing: ExistingTransactionRow) =>
        revokeWalletGrant(replayDb(existing), null, {
          organizationId,
          grantId,
          idempotencyKey: "revoke-key-1",
          reason: "revoke",
        });
      expect(await replay(revoked)).toMatchObject({
        applied: false,
        transactionId: "tx-1",
        grantId,
        revokedAtoms: 500n,
      });
      for (const change of [
        { reference_id: "01960000-0000-7000-8000-000000000099" },
        { reference_type: "grant_expire" },
        { kind: "GRANT_CREDIT" },
      ] as const)
        await expect(
          replay({ ...revoked, ...change }),
          JSON.stringify(change),
        ).rejects.toMatchObject(conflict);
    });
  });
});
