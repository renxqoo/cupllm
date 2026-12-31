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
