import { describe, expect, test } from "bun:test";
import type { RedisClient, SQL } from "bun";
import {
  adminAdjustWallet,
  createRedisEdgeIpGuard,
  grantCredit,
  revokeWalletGrant,
} from "../index.ts";
import { createChargeColumnArrays, pushChargeColumnRow } from "../settlement-charges-sql.ts";

describe("billing boundary and exception security regressions", () => {
  test("symptom BV-10: EdgeIpGuard marks localCacheIncomplete above 50000 blocked IPs and falls back to Redis PTTL instead of unblocking evicted IPs", async () => {
    const pttlLookups: string[] = [];
    const subListeners: ((msg: string, ch: string) => void)[] = [];
    const mockMain = {
      connected: true,
      async connect() {},
      close() {},
      async send(cmd: string, args: string[]) {
        if (cmd === "TIME") return [String(Math.floor(Date.now() / 1000)), "0"];
        if (cmd === "ZRANGEBYSCORE") return [];
        if (cmd === "PTTL") {
          pttlLookups.push(args[0]!);
          return args[0]!.endsWith(":198.51.100.1") ? 60_000 : -2;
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
      expect(subListeners.length).toBe(1);
      const emit = subListeners[0]!;
      emit("198.51.100.1|60000", "stg_bv10:edge:blocked");
      for (let i = 0; i < 50_005; i++) {
        emit(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}|60000`, "stg_bv10:edge:blocked");
      }

      const res = await guard.checkBeforeAuth("198.51.100.1", { ipRpmLimit: 0 });
      expect(res.allowed).toBe(false);
      if (!res.allowed) expect(res.reason).toBe("ip_auth_blocked");
      expect(pttlLookups.some((key) => key.endsWith(":198.51.100.1"))).toBe(true);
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

  test("symptom EB-03: pushChargeColumnRow strips NUL bytes and unpaired surrogates from settlement text columns", () => {
    const cols = createChargeColumnArrays();
    pushChargeColumnRow(cols, {
      chargeId: "01960000-0000-7000-8000-000000000001",
      createdAt: "2026-12-24T00:00:00.000Z",
      subDeducted: 0n,
      grantDeducted: 0n,
      cashDeducted: 100n,
      supplierCurrency: "USD",
      supplierCostAtoms: 50n,
      supplierCostUsdAtoms: 50n,
      pricingSnapshotId: null,
      item: {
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
        errorCode: "err\0\uDC00_bad",
        responseId: "resp\0\uD800_id",
        latencyMs: 12,
      },
    });

    expect(cols.responseId[0]).not.toContain("\0");
    expect(cols.errorCode[0]).not.toContain("\0");
    expect(cols.responseId[0]).toBe(cols.responseId[0]!.toWellFormed());
    expect(cols.errorCode[0]).toBe(cols.errorCode[0]!.toWellFormed());
  });

  test("symptom EB-13(3): adminAdjustWallet, grantCredit, and revokeWalletGrant throw 409 IDEMPOTENCY_KEY_CONFLICT on mismatched replay parameters", async () => {
    const ORG_A = "01960000-0000-7000-8000-0000000000a1";
    const GRANT_1 = "01960000-0000-7000-8000-0000000000b1";

    const makeConflictDb = (existingTx: Record<string, unknown>): SQL => {
      const sqlFn = (async (strings: TemplateStringsArray) => {
        const q = strings.join("?");
        if (q.includes("FROM public.wallet_transactions") && q.includes("idempotency_key")) {
          return [existingTx];
        }
        if (q.includes("FROM public.wallets")) {
          return [
            {
              organization_id: ORG_A,
              currency: "USD",
              cash_atoms: "1000",
              balance_version: "1",
              frozen_debt: false,
            },
          ];
        }
        if (q.includes("FROM public.wallet_grants")) {
          return [
            {
              id: GRANT_1,
              organization_id: ORG_A,
              currency: "USD",
              remaining_atoms: "500",
              initial_atoms: "500",
              revoked_at: null,
              expires_at: null,
            },
          ];
        }
        return [];
      }) as unknown as SQL;
      (
        sqlFn as unknown as {
          begin: (arg1: unknown, arg2?: unknown) => Promise<unknown>;
          array: (v: unknown) => unknown;
        }
      ).begin = async (arg1: unknown, arg2?: unknown) => {
        const cb = (typeof arg1 === "function" ? arg1 : arg2) as (tx: SQL) => Promise<unknown>;
        return cb(sqlFn);
      };
      (sqlFn as unknown as { array: (v: unknown) => unknown }).array = (v: unknown) => v;
      return sqlFn;
    };

    const adjustDb = makeConflictDb({
      id: "tx-1",
      organization_id: ORG_A,
      kind: "ADMIN_ADJUST",
      currency: "USD",
      cash_delta_atoms: "500",
      grant_delta_atoms: "0",
      balance_version: "2",
      reference_type: null,
      reference_id: null,
    });
    for (const cashDeltaAtoms of [-500n, 1n, 499n, 501n, 999n]) {
      await expect(
        adminAdjustWallet(adjustDb, null, {
          organizationId: ORG_A,
          cashDeltaAtoms,
          idempotencyKey: "adj-key-1",
          reason: "diff",
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT", httpStatus: 409 });
    }
    const grantDb = makeConflictDb({
      id: "tx-2",
      organization_id: ORG_A,
      kind: "GRANT",
      currency: "USD",
      cash_delta_atoms: "0",
      grant_delta_atoms: "500",
      balance_version: "2",
      reference_type: null,
      reference_id: null,
    });
    for (const amountAtoms of [1n, 499n, 501n, 999n]) {
      await expect(
        grantCredit(grantDb, null, {
          organizationId: ORG_A,
          amountAtoms,
          source: "ADMIN_GRANT",
          idempotencyKey: "grant-key-1",
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT", httpStatus: 409 });
    }
    const revokeDb = makeConflictDb({
      id: "tx-3",
      organization_id: ORG_A,
      kind: "GRANT_REVOKE",
      currency: "USD",
      cash_delta_atoms: "0",
      grant_delta_atoms: "-500",
      balance_version: "3",
      reference_type: "wallet_grant",
      reference_id: "01960000-0000-7000-8000-000000000099",
    });
    await expect(
      revokeWalletGrant(revokeDb, null, {
        organizationId: ORG_A,
        grantId: GRANT_1,
        idempotencyKey: "revoke-key-1",
        reason: "revoke",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT", httpStatus: 409 });
  });
});
