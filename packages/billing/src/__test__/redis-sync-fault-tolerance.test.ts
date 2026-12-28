import { describe, expect, test } from "bun:test";
import { flushSystemEvents } from "@gateway/db";
import type { SQL } from "bun";
import {
  type QuotaGuard,
  batchUpsertMemberAllocations,
  revokeMemberAllocation,
  revokeWalletGrant,
  updateMemberAllocation,
  upsertMemberAllocation,
} from "../index.ts";

const ORG_A = "00000000-0000-7000-8000-000000000001";

describe("Post-commit Redis sync fault tolerance", () => {
  test("symptom: revokeWalletGrant and member allocation mutations succeed after PG commit even when post-commit Redis sync fails", async () => {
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

    const runQuery = async (sqlText: string) => {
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
      if (sqlText.includes("FROM public.wallet_transactions WHERE idempotency_key")) return [];
      if (sqlText.includes("FROM public.wallet_grants") && sqlText.includes("FOR UPDATE")) {
        return [
          {
            id: grantId,
            organization_id: ORG_A,
            source: "ADMIN_GRANT",
            remaining_atoms: "250",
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
            grant_atoms: "0",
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
      async (strings: TemplateStringsArray) => runQuery(strings.join("?")),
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
