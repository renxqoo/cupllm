import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { SQL } from "bun";
import { convertReferralRewardAtomsWithFx } from "../currency.ts";
import {
  PaymentError,
  type VerifiedWebhookEvent,
  createStripeAdapter,
  handlePaymentWebhook,
  initiateOrderRefund,
} from "../index.ts";
import {
  TEST_ORDER_ID,
  TEST_ORG_ID,
  createInMemoryPaymentsDb,
  makeOrder,
  makeStubAdapter,
} from "./mem-payments-db.ts";

const PLAN_ID = "44444444-4444-4444-8444-444444444444";
const OLD_SUB_ID = "55555555-5555-4555-8555-555555555551";
const NEW_SUB_ID = "55555555-5555-4555-8555-555555555552";
const NOW_SEC = 1_760_000_000;

function stripeSig(body: Uint8Array, secret: string, ts = NOW_SEC): string {
  const mac = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${ts}.`, "utf8"), body]))
    .digest("hex");
  return `t=${ts},v1=${mac}`;
}

function makeWallet(cashAtoms: bigint) {
  return new Map([
    [
      TEST_ORG_ID,
      {
        organization_id: TEST_ORG_ID,
        currency: "USD" as const,
        cash_atoms: cashAtoms,
        balance_version: 1n,
        frozen_debt: cashAtoms < 0n,
      },
    ],
  ]);
}

describe("payments boundary and exception security regressions", () => {
  test("symptom BV-04: refunding a cancelled subscription claws back exact consumed atoms and never cancels a newer active subscription", async () => {
    const { db, state } = createInMemoryPaymentsDb({
      wallets: makeWallet(10_000_000_000n),
      orders: new Map([
        [
          TEST_ORDER_ID,
          makeOrder({
            id: TEST_ORDER_ID,
            kind: "SUBSCRIPTION",
            plan_id: PLAN_ID,
            fiat_amount_cents: 2000,
            credit_atoms: "20000000000",
          }),
        ],
      ]),
      subs: new Map([
        [
          OLD_SUB_ID,
          {
            id: OLD_SUB_ID,
            organization_id: TEST_ORG_ID,
            plan_id: PLAN_ID,
            status: "CANCELLED",
            allowance_atoms: 20_000_000_000n,
            remaining_atoms: 0n,
            reset_interval: "MONTHLY",
            external_subscription_id: "sub_old",
            price_fiat_cents: 2000,
            price_fiat_currency: "USD",
          },
        ],
        [
          NEW_SUB_ID,
          {
            id: NEW_SUB_ID,
            organization_id: TEST_ORG_ID,
            plan_id: PLAN_ID,
            status: "ACTIVE",
            allowance_atoms: 20_000_000_000n,
            remaining_atoms: 20_000_000_000n,
            reset_interval: "MONTHLY",
            external_subscription_id: "sub_new",
            price_fiat_cents: 2000,
            price_fiat_currency: "USD",
          },
        ],
      ]),
      walletTxs: [
        {
          id: "77777777-7777-4777-8777-777777777771",
          idempotency_key: `sub_grant:${TEST_ORDER_ID}`,
          reference_type: "payment_order",
          reference_id: TEST_ORDER_ID,
          subscription_id: OLD_SUB_ID,
          kind: "SUBSCRIPTION_GRANT",
          cash_delta_atoms: 0n,
          sub_delta_atoms: 20_000_000_000n,
        },
        {
          id: "77777777-7777-4777-8777-777777777772",
          idempotency_key: `sub_expire:${OLD_SUB_ID}`,
          reference_type: "subscription",
          reference_id: OLD_SUB_ID,
          subscription_id: OLD_SUB_ID,
          kind: "SUBSCRIPTION_EXPIRE",
          cash_delta_atoms: 0n,
          sub_delta_atoms: -14_000_000_000n,
        },
      ],
    });

    await initiateOrderRefund(db, null, {
      paymentOrderId: TEST_ORDER_ID,
      provider: "stripe",
      fiatCents: 2000,
      kind: "CHARGEBACK",
      externalRefundId: "dp_cancelled_sub_1",
      reason: "dispute_after_cancel",
      idempotencyKey: "cb-cancelled-sub-1",
      adapter: makeStubAdapter(),
    });

    expect(state.subs.get(NEW_SUB_ID)?.status).toBe("ACTIVE");
    expect(state.subs.get(NEW_SUB_ID)?.remaining_atoms).toBe(20_000_000_000n);
    expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(4_000_000_000n);
  });

  test("symptom BV-04: multi-period subscription chargeback bounds expiry to the refunded period instead of subtracting later periods", async () => {
    const { db, state } = createInMemoryPaymentsDb({
      wallets: makeWallet(25_000_000_000n),
      orders: new Map([
        [
          TEST_ORDER_ID,
          makeOrder({
            id: TEST_ORDER_ID,
            kind: "SUBSCRIPTION",
            plan_id: PLAN_ID,
            fiat_amount_cents: 2000,
            credit_atoms: "20000000000",
            paid_at: "2026-11-01T00:00:00.000Z",
          }),
        ],
      ]),
      subs: new Map([
        [
          OLD_SUB_ID,
          {
            id: OLD_SUB_ID,
            organization_id: TEST_ORG_ID,
            plan_id: PLAN_ID,
            status: "CANCELLED",
            allowance_atoms: 20_000_000_000n,
            remaining_atoms: 0n,
            reset_interval: "MONTHLY",
            external_subscription_id: "sub_multi",
            price_fiat_cents: 2000,
            price_fiat_currency: "USD",
          },
        ],
      ]),
      walletTxs: [
        {
          id: "77777777-7777-4777-8777-777777777781",
          idempotency_key: `sub_grant:${TEST_ORDER_ID}`,
          reference_type: "payment_order",
          reference_id: TEST_ORDER_ID,
          subscription_id: OLD_SUB_ID,
          kind: "SUBSCRIPTION_GRANT",
          cash_delta_atoms: 0n,
          sub_delta_atoms: 20_000_000_000n,
        },
        {
          id: "77777777-7777-4777-8777-777777777782",
          idempotency_key: `sub_reset:p2`,
          reference_type: "payment_order",
          reference_id: "11111111-1111-4111-8111-111111111199",
          subscription_id: OLD_SUB_ID,
          kind: "SUBSCRIPTION_RESET",
          cash_delta_atoms: 0n,
          sub_delta_atoms: 20_000_000_000n,
        },
        {
          id: "77777777-7777-4777-8777-777777777783",
          idempotency_key: `sub_expire:p2`,
          reference_type: "subscription",
          reference_id: OLD_SUB_ID,
          subscription_id: OLD_SUB_ID,
          kind: "SUBSCRIPTION_EXPIRE",
          cash_delta_atoms: 0n,
          sub_delta_atoms: -20_000_000_000n,
        },
      ],
    });

    await initiateOrderRefund(db, null, {
      paymentOrderId: TEST_ORDER_ID,
      provider: "stripe",
      fiatCents: 2000,
      kind: "CHARGEBACK",
      externalRefundId: "dp_period1_multi",
      reason: "dispute_period_1",
      idempotencyKey: "cb-period1-multi",
      adapter: makeStubAdapter(),
    });

    expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(5_000_000_000n);
  });

  test("symptom BV-12: Alipay cumulative refund_fee webhook computes incremental delta on 2nd partial refund and stays idempotent on out-of-order delayed retry", async () => {
    const { db, state } = createInMemoryPaymentsDb({
      wallets: makeWallet(10_000_000_000n),
      orders: new Map([
        [
          TEST_ORDER_ID,
          makeOrder({
            id: TEST_ORDER_ID,
            provider: "alipay",
            external_id: "2026122422001400001",
            fiat_currency: "CNY",
            fiat_amount_cents: 1000,
            credit_atoms: "10000000000",
          }),
        ],
      ]),
    });

    const firstEvent: VerifiedWebhookEvent = {
      type: "order.refunded",
      provider: "alipay",
      orderId: TEST_ORDER_ID,
      externalOrderId: "2026122422001400001",
      externalRefundId: "ali_ref_1",
      fiatCents: 300,
      cumulativeRefundFiatCents: 300,
      fiatCurrency: "CNY",
    };
    const secondEvent: VerifiedWebhookEvent = {
      type: "order.refunded",
      provider: "alipay",
      orderId: TEST_ORDER_ID,
      externalOrderId: "2026122422001400001",
      externalRefundId: "ali_ref_2",
      fiatCents: 700,
      cumulativeRefundFiatCents: 700,
      fiatCurrency: "CNY",
    };

    const adapter1 = makeStubAdapter({
      provider: "alipay",
      verifyWebhook: async () => firstEvent,
    });
    const res1 = await handlePaymentWebhook(db, null, adapter1, new Uint8Array(), new Headers());
    expect(res1.applied).toBe(true);
    expect(state.orders.get(TEST_ORDER_ID)?.refunded_fiat_cents).toBe(300);

    const adapter2 = makeStubAdapter({
      provider: "alipay",
      verifyWebhook: async () => secondEvent,
    });
    const res2 = await handlePaymentWebhook(db, null, adapter2, new Uint8Array(), new Headers());
    expect(res2.applied).toBe(true);
    expect(state.orders.get(TEST_ORDER_ID)?.refunded_fiat_cents).toBe(700);
    expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(3_000_000_000n);

    const thirdEvent: VerifiedWebhookEvent = {
      type: "order.refunded",
      provider: "alipay",
      orderId: TEST_ORDER_ID,
      externalOrderId: "2026122422001400001",
      externalRefundId: "ali_ref_3",
      fiatCents: 900,
      cumulativeRefundFiatCents: 900,
      fiatCurrency: "CNY",
    };
    const adapter3 = makeStubAdapter({
      provider: "alipay",
      verifyWebhook: async () => thirdEvent,
    });
    const res3 = await handlePaymentWebhook(db, null, adapter3, new Uint8Array(), new Headers());
    expect(res3.applied).toBe(true);
    expect(state.orders.get(TEST_ORDER_ID)?.refunded_fiat_cents).toBe(900);

    const delayedRetryOfSecond = makeStubAdapter({
      provider: "alipay",
      verifyWebhook: async () => secondEvent,
    });
    const retryRes = await handlePaymentWebhook(
      db,
      null,
      delayedRetryOfSecond,
      new Uint8Array(),
      new Headers(),
    );
    expect(retryRes.applied).toBe(false);
    expect(state.orders.get(TEST_ORDER_ID)?.refunded_fiat_cents).toBe(900);
    expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(1_000_000_000n);
  });

  test("symptom EB-05: Stripe resolves in_ invoice payment_intent on refund and emits externalPaymentId on invoice.paid", async () => {
    const secret = "whsec_eb05";
    const seenUrls: string[] = [];
    const seenBodies: string[] = [];
    const adapter = createStripeAdapter({
      secretKey: "sk_test_eb05",
      webhookSecret: secret,
      nowSec: () => NOW_SEC,
      http: {
        fetchFn: async (url, init) => {
          const href = `${url.pathname}${url.search}`;
          seenUrls.push(href);
          if (typeof init.body === "string") seenBodies.push(init.body);
          if (url.pathname === "/v1/invoices/in_renew_01") {
            return Response.json({ id: "in_renew_01", payment_intent: "pi_from_inv_01" });
          }
          if (url.pathname === "/v1/refunds") {
            return Response.json({ id: "re_inv_01", status: "succeeded", amount: 500 });
          }
          return Response.json({
            id: "ch_1",
            payment_intent: "pi_from_inv_01",
            invoice: "in_renew_01",
          });
        },
      },
    });

    const invPayload = new TextEncoder().encode(
      JSON.stringify({
        id: "evt_inv_paid_1",
        type: "invoice.paid",
        data: {
          object: {
            id: "in_renew_01",
            billing_reason: "subscription_cycle",
            amount_paid: 2000,
            currency: "usd",
            subscription: "sub_renew_01",
            payment_intent: "pi_from_inv_01",
            period_start: NOW_SEC,
            period_end: NOW_SEC + 86400 * 30,
          },
        },
      }),
    );
    const invEv = await adapter.verifyWebhook(
      invPayload,
      new Headers({ "stripe-signature": stripeSig(invPayload, secret) }),
    );
    expect(invEv?.type).toBe("subscription.renewed");
    if (invEv?.type === "subscription.renewed") {
      expect(invEv.externalPaymentId).toBe("pi_from_inv_01");
    }

    const refRes = await adapter.refund({
      orderId: TEST_ORDER_ID,
      externalOrderId: "in_renew_01",
      refundRequestId: "ref_inv_01",
      fiatCents: 500,
      totalFiatCents: 2000,
      fiatCurrency: "USD",
    });
    expect(refRes.externalRefundId).toBe("re_inv_01");
    expect(seenUrls.some((u) => u.endsWith("/v1/invoices/in_renew_01"))).toBe(true);
    expect(seenBodies.some((b) => b.includes("payment_intent=pi_from_inv_01"))).toBe(true);

    const transientAdapter = createStripeAdapter({
      secretKey: "sk_test_eb05",
      webhookSecret: secret,
      nowSec: () => NOW_SEC,
      http: {
        fetchFn: async () => new Response("upstream down", { status: 502 }),
      },
    });
    const checkoutPayload = new TextEncoder().encode(
      JSON.stringify({
        id: "evt_cs_transient",
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_sub_transient",
            payment_status: "paid",
            amount_total: 2000,
            currency: "usd",
            invoice: "in_transient_502",
            subscription: "sub_transient",
            metadata: { payment_order_id: TEST_ORDER_ID },
          },
        },
      }),
    );
    await expect(
      transientAdapter.verifyWebhook(
        checkoutPayload,
        new Headers({ "stripe-signature": stripeSig(checkoutPayload, secret) }),
      ),
    ).rejects.toThrow(PaymentError);
  });

  test("symptom EB-06: convertReferralRewardAtomsWithFx uses inverse FX rate when only reverse pair exists", async () => {
    const fakeSql = (async (strings: TemplateStringsArray, ...vals: unknown[]) => {
      const q = strings.join("?");
      if (q.includes("FROM public.currencies")) {
        const code = String(vals[0]);
        return [
          {
            code,
            decimals: 9,
            minor_digits: 2,
            fiat_payment_enabled: true,
            settlement_enabled: true,
          },
        ];
      }
      if (q.includes("FROM public.fx_rate_versions")) {
        const from = String(vals[0]);
        const to = String(vals[1]);
        if (from === "CNY" && to === "USD") {
          return [
            {
              id: "fx-rev-1",
              base_currency: "CNY",
              quote_currency: "USD",
              rate_numerator: "7",
              rate_denominator: "50",
            },
          ];
        }
        return [];
      }
      return [];
    }) as unknown as SQL;

    for (const [baseAtoms, expected] of [
      [9n, 0n],
      [10n, 7n],
      [69n, 42n],
      [70n, 50n],
      [1_400_000_000n, 1_000_000_000n],
    ] as const) {
      const converted = await convertReferralRewardAtomsWithFx(fakeSql, {
        baseAtoms,
        srcCur: "USD",
        dstCur: "CNY",
        rateBps: 1000,
        pointsPerUsd: 1_000_000_000n,
      });
      expect(converted).toBe(expected);
    }
  });

  test("symptom EB-11: manual CHARGEBACK rejects missing externalRefundId and skips PSP refund call when externalRefundId is provided", async () => {
    let pspRefundCalls = 0;
    const { db, state } = createInMemoryPaymentsDb({
      wallets: makeWallet(10_000_000_000n),
      orders: new Map([
        [
          TEST_ORDER_ID,
          makeOrder({
            id: TEST_ORDER_ID,
            kind: "TOPUP",
            fiat_amount_cents: 1000,
            credit_atoms: "10000000000",
          }),
        ],
      ]),
    });
    const adapter = makeStubAdapter({
      refund: async () => {
        pspRefundCalls += 1;
        return { externalRefundId: "re_should_not_run", status: "SUCCEEDED" };
      },
    });

    for (const externalRefundId of [undefined, "", " ", "\t", "\u3000"]) {
      const attempt = initiateOrderRefund(db, null, {
        paymentOrderId: TEST_ORDER_ID,
        provider: "stripe",
        fiatCents: 1000,
        kind: "CHARGEBACK",
        reason: "dispute",
        idempotencyKey: "cb-missing-id",
        externalRefundId,
        adapter,
      });
      await expect(attempt).rejects.toBeInstanceOf(PaymentError);
      await expect(attempt).rejects.toMatchObject({
        code: "EXTERNAL_REFUND_ID_REQUIRED",
        statusCode: 400,
      });
      expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(10_000_000_000n);
    }
    expect(pspRefundCalls).toBe(0);

    await initiateOrderRefund(db, null, {
      paymentOrderId: TEST_ORDER_ID,
      provider: "stripe",
      fiatCents: 1000,
      kind: "CHARGEBACK",
      reason: "dispute",
      externalRefundId: "dp_manual_01",
      idempotencyKey: "cb-with-id",
      adapter,
    });
    expect(pspRefundCalls).toBe(0);
    expect(state.orders.get(TEST_ORDER_ID)?.refunded_fiat_cents).toBe(1000);
    expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(0n);
  });
});
