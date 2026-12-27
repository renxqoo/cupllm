import { expect, test } from "bun:test";
import { createDbPool, fastUuidV7, migrateDatabase, SCHEMA_VERSION } from "@gateway/db";
import { initiateOrderRefund } from "@gateway/payments";
import { seedBillingOrg, seedBillingPlan, startIsolatedPgRedis } from "./v6-test-infra.ts";

test("0019 refunds still recognize the original request after a provider replaces the refund ID", async () => {
  const infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-refund-upgrade-",
    pgUser: "refund_upgrade_pg",
    dbName: "stg_refund_upgrade",
  });
  try {
    await infra.db.unsafe("CREATE DATABASE refund_history");
    const db = createDbPool(new URL("/refund_history", infra.databaseUrl).toString(), "migration");
    try {
      expect(await migrateDatabase(db, 2026122704)).toBe(2026122704);
      const { orgId } = await seedBillingOrg(db, 1, "USD");
      const planId = await seedBillingPlan(db, "USD", 5000n);
      const cases = [
        {
          orderId: fastUuidV7(),
          refundId: fastUuidV7(),
          key: "operator:partial:sub",
          providerId: "re_partial",
          cents: 400,
          sub: false,
        },
        {
          orderId: fastUuidV7(),
          refundId: fastUuidV7(),
          key: "operator:plan:sub",
          providerId: "re_plan",
          cents: 1000,
          sub: true,
        },
      ];
      for (const { orderId, refundId, key, providerId, cents, sub } of cases) {
        await db`
          INSERT INTO public.payment_orders (id, organization_id, kind, plan_id, provider, external_id,
            fiat_currency, fiat_amount_cents, credit_currency, credit_atoms, refunded_fiat_cents, refunded_credit_atoms, status)
          VALUES (${orderId}::uuid, ${orgId}::uuid, ${sub ? "SUBSCRIPTION" : "TOPUP"}, ${sub ? planId : null}::uuid,
            'stripe', ${"pi_" + orderId}, 'USD', 1000, 'USD', ${sub ? 0 : 10000}, ${cents}, ${sub ? 0 : 4000},
            ${sub ? "REFUNDED" : "PARTIALLY_REFUNDED"})
        `;
        await db`
          INSERT INTO public.payment_refunds (id,payment_order_id,provider,external_refund_id,kind,fiat_cents,credit_atoms,status)
          VALUES (${refundId}::uuid,${orderId}::uuid,'stripe',${providerId},'REFUND',${cents},${sub ? 0 : 4000},'SUCCEEDED')
        `;
        await db`
          INSERT INTO public.wallet_transactions (organization_id,idempotency_key,kind,currency,cash_delta_atoms,sub_delta_atoms,reference_type,reference_id,balance_version)
          VALUES (${orgId}::uuid,${"payment_refund:stripe:" + key + (sub ? ":sub" : "")},${sub ? "SUBSCRIPTION_EXPIRE" : "REFUND"},
            'USD',${sub ? 0 : -4000},${sub ? -5000 : 0},'payment_refund',${refundId},${sub ? 2 : 1})
        `;
      }
      expect(await migrateDatabase(db)).toBe(SCHEMA_VERSION);
      expect(await migrateDatabase(db)).toBe(SCHEMA_VERSION);
      for (const { orderId, refundId, key, providerId, cents } of cases) {
        const retry = {
          paymentOrderId: orderId,
          idempotencyKey: key,
          kind: "REFUND",
          fiatCents: cents,
          reason: "retry",
        } as const;
        expect(await initiateOrderRefund(db, null, retry)).toMatchObject({
          applied: false,
          refundId,
          externalRefundId: providerId,
          refundStatus: "SUCCEEDED",
        });
        await expect(
          initiateOrderRefund(db, null, { ...retry, fiatCents: cents - 1 }),
        ).rejects.toMatchObject({
          code: "IDEMPOTENCY_KEY_CONFLICT",
          statusCode: 409,
        });
      }
      expect(await db`SELECT count(*)::int AS refunds FROM public.payment_refunds`).toEqual([
        { refunds: 2 },
      ]);
      expect(await db`SELECT count(*)::int AS entries FROM public.wallet_transactions`).toEqual([
        { entries: 2 },
      ]);
    } finally {
      await db.close({ timeout: 2 });
    }
  } finally {
    await infra.stop();
  }
}, 30000);
