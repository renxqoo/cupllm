import { describe, expect, test } from "bun:test";
import { flushSystemEvents } from "@gateway/db";
import type { SQL } from "bun";
import {
  type HydratedOrgBalance,
  type QuotaGuard,
  batchUpsertMemberAllocations,
  revokeMemberAllocation,
  revokeWalletGrant,
  updateMemberAllocation,
  upsertMemberAllocation,
} from "../index.ts";

const ORG_A = "00000000-0000-7000-8000-000000000001";

describe("Post-commit Redis sync fault tolerance", () => {
  function mutationFixture(remaining: bigint) {
    const ledger: Record<string, unknown>[] = [];
    let grantBalance = remaining;
    const grantId = "01960000-0000-7000-8000-000000000101";
    const userId = "01960000-0000-7000-8000-000000000102";
    const allocId = "01960000-0000-7000-8000-000000000103";
    const allocRow = {
      id: allocId,
      organization_id: ORG_A,
      user_id: userId,
      currency: "USD",
      allocated_atoms: "500",
      spent_atoms: "100",
      expires_at: null,
      expires_at_ms: "0",
      revoked_at: null,
      revoked_by_user_id: null,
      reason: "team budget",
      allocation_version: "2",
      created_at: "2026-12-21T00:00:00.000Z",
    };

    const runQuery = async (sqlText: string, values: unknown[] = []) => {
      if (sqlText.includes("INSERT INTO public.wallet_transactions")) {
        const columns = sqlText.slice(sqlText.indexOf("(") + 1, sqlText.indexOf(")")).split(",");
        ledger.push(Object.fromEntries(columns.map((key, index) => [key.trim(), values[index]])));
        return [];
      }
      if (sqlText.includes("FROM public.wallets WHERE organization_id = ANY")) {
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
      if (sqlText.includes("FROM public.wallet_transactions WHERE idempotency_key")) {
        return ledger.filter((row) => row.idempotency_key === values[0]);
      }
      if (sqlText.includes("UPDATE public.wallet_grants") && values[0] === grantId) {
        grantBalance = 0n;
        return [];
      }
      if (sqlText.includes("FROM public.wallet_grants") && sqlText.includes("FOR UPDATE")) {
        return [
          {
            id: grantId,
            organization_id: ORG_A,
            source: "ADMIN_GRANT",
            remaining_atoms: String(grantBalance),
            expired_at: null,
          },
        ];
      }
      if (sqlText.includes("WITH eff AS")) {
        return [
          {
            organization_id: ORG_A,
            currency: "USD",
            cash_atoms: "1000",
            balance_version: "2",
            frozen_debt: false,
            hydrated_as_of_ms: "1700000000000",
            grant_atoms: String(grantBalance),
            sub_atoms: "0",
            next_expiry_ms: "0",
            has_pending: false,
          },
        ];
      }
      if (sqlText.includes("FROM public.organizations")) return [{ kind: "TEAM" }];
      if (sqlText.includes("FROM public.org_members")) return [{ user_id: userId }];
      if (sqlText.includes("FROM public.enterprise_member_allocations")) {
        if (sqlText.includes("max(allocation_version)")) return [{ max_ver: "1" }];
        return [allocRow];
      }
      if (
        sqlText.includes("UPDATE public.enterprise_member_allocations") ||
        sqlText.includes("INSERT INTO public.enterprise_member_allocations")
      ) {
        return [
          sqlText.includes("revoked_at = now()")
            ? { ...allocRow, revoked_at: "2026-12-21T00:00:01.000Z", allocation_version: "3" }
            : allocRow,
        ];
      }
      return [];
    };

    const fakeTx = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) =>
        runQuery(strings.join("?"), values),
      {
        unsafe: async (sqlText: string) => runQuery(sqlText),
        array: (v: unknown) => v,
        json: (v: unknown) => v,
      },
    );
    const events: { code: string; service: string; occurrences: number }[] = [];
    const fakeDb = Object.assign(
      async (strings: TemplateStringsArray, rows: typeof events) => {
        if (strings.join("").includes("public.system_events")) events.push(...rows);
        return [];
      },
      {
        json: fakeTx.json,
        begin: async (_iso: string, fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
      },
    ) as unknown as SQL;

    return { fakeDb, grantId, userId, allocId, events, ledger };
  }

  for (const amount of [1n, 250n, 9_007_199_254_740_993n]) {
    for (const failures of [[], [1], [2], [1, 2]]) {
      test(`grant revocation of ${amount} atoms commits once with Redis failures on attempts ${failures.join(",") || "none"}`, async () => {
        const { fakeDb, grantId, events, ledger } = mutationFixture(amount);
        const syncedBalances: bigint[] = [];
        const guard = {
          syncBalance: async (snapshot: HydratedOrgBalance) => {
            syncedBalances.push(snapshot.grantAtoms);
            if (failures.includes(syncedBalances.length))
              throw new Error("redis_down_grant_revoke");
            return true;
          },
        } as unknown as QuotaGuard;
        const revoke = () =>
          revokeWalletGrant(fakeDb, guard, {
            organizationId: ORG_A,
            grantId,
            reason: "manual clawback",
            idempotencyKey: "revoke-grant-retry",
          });
        const first = await revoke();
        expect(first).toMatchObject({ applied: true, revokedAtoms: amount, grantId });
        expect(first.transactionId).toBeTruthy();
        expect(ledger).toHaveLength(1);
        expect(syncedBalances).toEqual([0n]);
        expect(await revoke()).toMatchObject({
          applied: false,
          transactionId: first.transactionId,
          auditLogId: null,
          revokedAtoms: amount,
          grantId,
        });
        expect(ledger).toHaveLength(1);
        expect(ledger[0]).toMatchObject({
          id: first.transactionId,
          kind: "GRANT_EXPIRE",
          grant_delta_atoms: String(-amount),
          cash_delta_atoms: "0",
          sub_delta_atoms: "0",
          reference_id: grantId,
        });
        await flushSystemEvents(fakeDb);
        expect(syncedBalances).toEqual([0n, 0n]);
        expect(
          events
            .filter((event) => event.code === "redis_sync_failed")
            .reduce((sum, event) => sum + event.occurrences, 0),
        ).toBe(failures.length);
      });
    }
  }

  test("symptom: revokeWalletGrant and member allocation mutations succeed after PG commit even when post-commit Redis sync fails", async () => {
    const { fakeDb, grantId, userId, allocId, events } = mutationFixture(250n);
    let syncAttempts = 0;
    const failingQg = {
      syncBalance: async () => {
        syncAttempts += 1;
        throw new Error("redis_down_grant_revoke");
      },
      syncMemberAllocation: async () => {
        syncAttempts += 1;
        throw new Error("redis_down_member_alloc");
      },
    } as unknown as QuotaGuard;

    const revoked = await revokeWalletGrant(fakeDb, failingQg, {
      organizationId: ORG_A,
      grantId,
      reason: "manual clawback",
      idempotencyKey: "revoke-grant-fault-1",
    });
    expect(revoked.applied).toBe(true);
    expect(revoked.revokedAtoms).toBe(250n);

    const upserted = await upsertMemberAllocation(fakeDb, failingQg, {
      organizationId: ORG_A,
      userId,
      allocatedAtoms: 500n,
    });
    expect(upserted.allocation.id).toBe(allocId);

    const updated = await updateMemberAllocation(fakeDb, failingQg, {
      organizationId: ORG_A,
      allocationId: allocId,
      allocatedAtoms: 600n,
    });
    expect(updated.allocation.id).toBe(allocId);

    const batched = await batchUpsertMemberAllocations(fakeDb, failingQg, {
      organizationId: ORG_A,
      items: [{ userId, allocatedAtoms: 500n }],
    });
    expect(batched.allocations).toHaveLength(1);

    const revokedAlloc = await revokeMemberAllocation(fakeDb, failingQg, {
      organizationId: ORG_A,
      allocationId: allocId,
    });
    expect(revokedAlloc.revoked).toBe(true);

    await flushSystemEvents(fakeDb);
    expect(syncAttempts).toBe(5);
    const syncFailedOccurrences = events
      .filter((ev) => ev.code === "redis_sync_failed")
      .reduce((sum, ev) => sum + ev.occurrences, 0);
    expect(syncFailedOccurrences).toBe(5);
  });
});
