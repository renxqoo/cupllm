import { afterAll, beforeAll, expect, test } from "bun:test";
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

test("the gateway and the worker cannot change balances outside the ledger columns or edit the audit log", async () => {
  for (const pool of ["gatewayDb", "workerDb"] as const) {
    const db = infra![pool];
    for (const statement of [
      "UPDATE public.wallets SET currency = currency",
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
