import { afterAll, beforeAll, expect, test } from "bun:test";
import { extractPgCode } from "@gateway/db";
import { startIsolatedPgRedis } from "./v6-test-infra.ts";

let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>> | null = null;

beforeAll(async () => {
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-roles-",
    pgUser: "roles_owner",
    dbName: "stg_roles",
  });
});

afterAll(async () => {
  await infra?.stop();
});

test.each(["gatewayDb", "workerDb"] as const)(
  "property: %s can enforce the cash settlement ceiling before commit",
  async (pool) => {
    const db = infra![pool];
    for (const limit of [1n, (1n << 52n) - 1n]) {
      const check = (n: bigint) =>
        db`SELECT public.checked_settlement_atoms(${String(n)}, ${String(limit)}::bigint) AS atoms`.execute();
      expect((await check(limit))[0]?.atoms).toBe(String(limit));
      expect(await check(limit + 1n).catch(extractPgCode)).toBe("P0001");
      expect(
        await infra!.consoleDb`SELECT public.checked_settlement_atoms('1', 1)`
          .execute()
          .catch(extractPgCode),
      ).toBe("42501");
    }
  },
);

test("each service login has the limited role that roles.sql defines for it", async () => {
  for (const [pool, own, denied] of [
    ["gatewayDb", "public.provider_files", ["public.sessions", "public.payment_orders"]],
    ["workerDb", "public.mail_jobs", ["public.sessions", "public.provider_files"]],
    ["consoleDb", "public.sessions", ["public.provider_files", "public.stored_responses"]],
  ] as const) {
    const db = infra![pool];
    expect(await db.unsafe(`SELECT * FROM ${own} LIMIT 1`)).toHaveLength(0);
    for (const table of denied) {
      await expect(
        db.unsafe(`SELECT * FROM ${table} LIMIT 1`).execute(),
        `${pool} ${table}`,
      ).rejects.toThrow("permission denied");
    }
    await expect(db.unsafe("CREATE TABLE public.extra (id int)").execute(), pool).rejects.toThrow(
      "permission denied",
    );
  }
});

test("property: every wallet column is writable by the gateway and worker exactly when it tracks balance or freshness", async () => {
  const columns = await infra!.db<{ column_name: string }[]>`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'wallets'
    ORDER BY ordinal_position
  `;
  const allowed = ["balance_version", "cash_atoms", "updated_at"];
  expect(columns.map(({ column_name }) => column_name)).toContain("currency");
  for (const pool of ["gatewayDb", "workerDb"] as const) {
    const db = infra![pool];
    const writable: string[] = [];
    for (const { column_name: column } of columns) {
      try {
        await db`UPDATE public.wallets SET ${db(column)} = DEFAULT WHERE false`;
        writable.push(column);
      } catch (error) {
        expect(extractPgCode(error), `${pool} ${column}`).toBe("42501");
      }
    }
    expect(writable.sort(), pool).toEqual(allowed);
  }
});

test("the gateway and worker cannot edit the audit log or delete ledger entries", async () => {
  for (const pool of ["gatewayDb", "workerDb"] as const) {
    const db = infra![pool];
    for (const statement of [
      "UPDATE public.admin_audit_logs SET action = action",
      "DELETE FROM public.admin_audit_logs",
      "DELETE FROM public.usage_charges",
      "DELETE FROM public.wallet_transactions",
    ]) {
      await expect(db.unsafe(statement).execute(), `${pool} ${statement}`).rejects.toThrow(
        "permission denied",
      );
    }
  }
});

test("only Console can read and append refund receipts, and no service can rewrite them", async () => {
  const read = "SELECT * FROM public.payment_refund_receipts";
  const append =
    "INSERT INTO public.payment_refund_receipts (provider, external_refund_id, payment_order_id, cumulative_fiat_cents) SELECT 'alipay', 'test', gen_random_uuid(), 1 WHERE false";
  for (const statement of [read, append]) {
    await infra!.consoleDb.unsafe(statement);
    for (const db of [infra!.gatewayDb, infra!.workerDb]) {
      expect(await db.unsafe(statement).execute().catch(extractPgCode), statement).toBe("42501");
    }
  }
  for (const db of [infra!.gatewayDb, infra!.workerDb, infra!.consoleDb]) {
    for (const statement of [
      "UPDATE public.payment_refund_receipts SET cumulative_fiat_cents = 1",
      "DELETE FROM public.payment_refund_receipts",
      "TRUNCATE public.payment_refund_receipts",
    ]) {
      expect(await db.unsafe(statement).execute().catch(extractPgCode), statement).toBe("42501");
    }
  }
});
