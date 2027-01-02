import { describe, expect, test } from "bun:test";
import {
  PaymentError,
  type VerifiedWebhookEvent,
  createTopupOrder,
  handlePaymentWebhook,
  initiateOrderRefund,
  issueInvoiceInTx,
} from "../index.ts";
import {
  deserializeRefundCompensation,
  isDefinitivePreExecutionRejection,
  serializeRefundCompensation,
} from "../order-refund.ts";
import {
  TEST_ORDER_ID,
  TEST_ORG_ID,
  createInMemoryPaymentsDb,
  makeOrder,
  makeStubAdapter,
} from "./mem-payments-db.ts";

const SUB_ORDER_ID = "33333333-3333-4333-8333-333333333333";
const PLAN_ID = "44444444-4444-4444-8444-444444444444";
const SUB_ID = "55555555-5555-4555-8555-555555555555";
const INV_ID = "66666666-6666-4666-8666-666666666666";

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

describe("Order refund, webhook, checkout, and invoice hardening regressions", () => {
  test("isDefinitivePreExecutionRejection classifies 4xx pre-execution rejections vs ambiguous 5xx/timeouts", () => {
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("STRIPE_API_ERROR", "bad req", 400)),
    ).toBe(true);
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("STRIPE_API_ERROR", "unauth", 401)),
    ).toBe(true);
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("STRIPE_API_ERROR", "forbidden", 403)),
    ).toBe(true);
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("STRIPE_API_ERROR", "missing", 404)),
    ).toBe(true);
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("STRIPE_API_ERROR", "unprocessable", 422)),
    ).toBe(true);
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("UNSUPPORTED_FIAT_CURRENCY", "cny", 400)),
    ).toBe(true);
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("INVALID_ARGUMENT", "bad arg", 400)),
    ).toBe(true);
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("MISSING_PAYMENT_INTENT", "no pi", 409)),
    ).toBe(true);

    expect(
      isDefinitivePreExecutionRejection(new PaymentError("STRIPE_API_ERROR", "timeout", 408)),
    ).toBe(false);
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("STRIPE_API_ERROR", "conflict", 409)),
    ).toBe(false);
    expect(
      isDefinitivePreExecutionRejection(
        new PaymentError("INVALID_WEBHOOK_PAYLOAD", "bad json", 400),
      ),
    ).toBe(false);
    expect(
      isDefinitivePreExecutionRejection(
        new PaymentError("UPSTREAM_RESPONSE_TOO_LARGE", "big", 502),
      ),
    ).toBe(false);
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("STRIPE_API_ERROR", "down", 502)),
    ).toBe(false);
    expect(
      isDefinitivePreExecutionRejection(new PaymentError("UPSTREAM_REQUEST_FAILED", "net", 502)),
    ).toBe(false);
    expect(isDefinitivePreExecutionRejection(new DOMException("aborted", "AbortError"))).toBe(
      false,
    );
    expect(isDefinitivePreExecutionRejection(new TypeError("network failed"))).toBe(false);
  });

  test("symptom: initiateOrderRefund blindly compensates wallet on ambiguous PSP 502/timeout instead of leaving refund PENDING", async () => {
    const { db, state } = createInMemoryPaymentsDb({
      wallets: makeWallet(10_000_000_000n),
      orders: new Map([[TEST_ORDER_ID, makeOrder()]]),
    });

    const timeoutAdapter = makeStubAdapter({
      refund: async () => {
        throw new DOMException("The operation was aborted", "AbortError");
      },
    });
    await expect(
      initiateOrderRefund(db, null, {
        paymentOrderId: TEST_ORDER_ID,
        fiatCents: 400,
        kind: "REFUND",
        reason: "timeout test",
        idempotencyKey: "req-timeout-001",
        adapter: timeoutAdapter,
      }),
    ).rejects.toMatchObject({ code: "PSP_REFUND_OUTCOME_UNKNOWN", statusCode: 502 });

    expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(6_000_000_000n);
    expect(state.orders.get(TEST_ORDER_ID)?.status).toBe("PARTIALLY_REFUNDED");
    expect(state.orders.get(TEST_ORDER_ID)?.refunded_fiat_cents).toBe(400);
    expect(state.refunds).toHaveLength(1);
    expect(state.refunds[0]?.status).toBe("PENDING");
    expect(state.refunds[0]?.external_refund_id).toBe("req-timeout-001");

    const { db: db502, state: state502 } = createInMemoryPaymentsDb({
      wallets: makeWallet(10_000_000_000n),
      orders: new Map([[TEST_ORDER_ID, makeOrder()]]),
    });
    const serverErrAdapter = makeStubAdapter({
      refund: async () => {
        throw new PaymentError("STRIPE_API_ERROR", "Stripe /v1/refunds HTTP 502", 502);
      },
    });
    await expect(
      initiateOrderRefund(db502, null, {
        paymentOrderId: TEST_ORDER_ID,
        fiatCents: 400,
        kind: "REFUND",
        reason: "502 test",
        idempotencyKey: "req-502-001",
        adapter: serverErrAdapter,
      }),
    ).rejects.toMatchObject({ code: "PSP_REFUND_OUTCOME_UNKNOWN", statusCode: 502 });
    expect(state502.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(6_000_000_000n);
    expect(state502.refunds[0]?.status).toBe("PENDING");

    const { db: db400, state: state400 } = createInMemoryPaymentsDb({
      wallets: makeWallet(10_000_000_000n),
      orders: new Map([[TEST_ORDER_ID, makeOrder()]]),
    });
    const reject400Adapter = makeStubAdapter({
      refund: async () => {
        throw new PaymentError("STRIPE_API_ERROR", "Stripe /v1/refunds HTTP 400", 400);
      },
    });
    await expect(
      initiateOrderRefund(db400, null, {
        paymentOrderId: TEST_ORDER_ID,
        fiatCents: 400,
        kind: "REFUND",
        reason: "definitive 400 test",
        idempotencyKey: "req-400-001",
        adapter: reject400Adapter,
      }),
    ).rejects.toMatchObject({ code: "STRIPE_API_ERROR", statusCode: 400 });
    expect(state400.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(10_000_000_000n);
    expect(state400.orders.get(TEST_ORDER_ID)?.status).toBe("PAID");
    expect(state400.orders.get(TEST_ORDER_ID)?.refunded_fiat_cents).toBe(0);
    expect(state400.refunds[0]?.status).toBe("FAILED");
  });

  test("symptom: concurrent CHARGEBACK webhook is blocked with 409 REFUND_IN_PROGRESS when a REFUND is PENDING, and unrelated REFUND webhook hijacks PENDING row", async () => {
    const { db, state } = createInMemoryPaymentsDb({
      wallets: makeWallet(6_000_000_000n),
      orders: new Map([
        [
          TEST_ORDER_ID,
          makeOrder({
            status: "PARTIALLY_REFUNDED",
            refunded_fiat_cents: 400,
            refunded_credit_atoms: "4000000000",
          }),
        ],
      ]),
      refunds: [
        {
          id: "77777777-7777-4777-8777-777777777777",
          payment_order_id: TEST_ORDER_ID,
          provider: "stripe",
          request_key: "req-admin-inflight-1",
          external_refund_id: "req-admin-inflight-1",
          kind: "REFUND",
          fiat_cents: 400,
          credit_atoms: "4000000000",
          bonus_clawback_atoms: "0",
          status: "PENDING",
        },
      ],
      invoices: [
        {
          id: INV_ID,
          organization_id: TEST_ORG_ID,
          payment_order_id: TEST_ORDER_ID,
          invoice_number: "INV-202612-1111111111111111",
          currency: "USD",
          amount_cents: 1000,
          status: "ISSUED",
          external_pdf_url: null,
        },
      ],
    });

    let nextEvent: VerifiedWebhookEvent = {
      type: "order.refunded",
      provider: "stripe",
      orderId: TEST_ORDER_ID,
      externalOrderId: "pi_test_001",
      externalRefundId: "re_unrelated_dashboard",
      fiatCents: 400,
      fiatCurrency: "USD",
    };
    const adapter = makeStubAdapter({
      verifyWebhook: async () => nextEvent,
    });

    await expect(
      handlePaymentWebhook(db, null, adapter, new Uint8Array(), new Headers()),
    ).rejects.toMatchObject({ code: "REFUND_IN_PROGRESS", statusCode: 409 });
    expect(state.refunds[0]?.status).toBe("PENDING");
    expect(state.refunds[0]?.external_refund_id).toBe("req-admin-inflight-1");

    nextEvent = {
      type: "order.chargeback",
      provider: "stripe",
      orderId: TEST_ORDER_ID,
      externalOrderId: "pi_test_001",
      externalRefundId: "dp_concurrent_1",
      fiatCents: 600,
      fiatCurrency: "USD",
    };
    const cbRes = await handlePaymentWebhook(db, null, adapter, new Uint8Array(), new Headers());
    expect(cbRes.applied).toBe(true);
    expect(cbRes.orderStatus).toBe("CHARGEBACK");
    expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(0n);
    expect(state.invoices[0]?.status).toBe("VOID");
    expect(state.refunds).toHaveLength(2);
    expect(state.refunds[0]?.status).toBe("PENDING");
    expect(state.refunds[1]?.kind).toBe("CHARGEBACK");
    expect(state.refunds[1]?.status).toBe("SUCCEEDED");

    nextEvent = {
      type: "order.refunded",
      provider: "stripe",
      orderId: TEST_ORDER_ID,
      externalOrderId: "pi_test_001",
      externalRefundId: "re_matched_1",
      refundRequestId: "req-admin-inflight-1",
      fiatCents: 400,
      fiatCurrency: "USD",
    };
    const matchedRes = await handlePaymentWebhook(
      db,
      null,
      adapter,
      new Uint8Array(),
      new Headers(),
    );
    expect(matchedRes.applied).toBe(true);
    expect(state.refunds[0]?.status).toBe("SUCCEEDED");
    expect(state.refunds[0]?.external_refund_id).toBe("re_matched_1");
    expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(0n);
  });

  test("symptom: partial REFUND on SUBSCRIPTION order cancels entire subscription and claws back 100% allowance", async () => {
    const { db, state } = createInMemoryPaymentsDb({
      walletTxs: [
        {
          id: crypto.randomUUID(),
          idempotency_key: `payment_order:${SUB_ORDER_ID}`,
          reference_type: "payment_order",
          reference_id: SUB_ORDER_ID,
          subscription_id: SUB_ID,
          kind: "SUBSCRIPTION_GRANT",
          cash_delta_atoms: 0n,
          sub_delta_atoms: 5_000_000_000n,
        },
      ],
      wallets: makeWallet(5_000_000_000n),
      orders: new Map([
        [
          SUB_ORDER_ID,
          makeOrder({
            id: SUB_ORDER_ID,
            kind: "SUBSCRIPTION",
            plan_id: PLAN_ID,
            fiat_amount_cents: 2000,
            credit_atoms: "0",
          }),
        ],
      ]),
      subs: new Map([
        [
          SUB_ID,
          {
            id: SUB_ID,
            organization_id: TEST_ORG_ID,
            plan_id: PLAN_ID,
            status: "ACTIVE",
            allowance_atoms: 5_000_000_000n,
            remaining_atoms: 4_000_000_000n,
            reset_interval: "MONTHLY",
            external_subscription_id: "sub_stripe_1",
            price_fiat_cents: 2000,
            price_fiat_currency: "USD",
          },
        ],
      ]),
    });

    let pspCalls = 0;
    const adapter = makeStubAdapter({
      refund: async (input) => {
        pspCalls += 1;
        return { externalRefundId: `re_${input.refundRequestId}`, status: "SUCCEEDED" };
      },
    });

    await expect(
      initiateOrderRefund(db, null, {
        paymentOrderId: SUB_ORDER_ID,
        fiatCents: 100,
        kind: "REFUND",
        reason: "$1 partial refund",
        idempotencyKey: "req-sub-partial-1",
        adapter,
      }),
    ).rejects.toMatchObject({
      code: "PARTIAL_SUBSCRIPTION_REFUND_UNSUPPORTED",
      statusCode: 400,
    });
    expect(pspCalls).toBe(0);
    expect(state.subs.get(SUB_ID)?.status).toBe("ACTIVE");
    expect(state.subs.get(SUB_ID)?.remaining_atoms).toBe(4_000_000_000n);
    expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(5_000_000_000n);

    const cbAdapter = makeStubAdapter({
      verifyWebhook: async () => ({
        type: "order.chargeback",
        provider: "stripe",
        orderId: SUB_ORDER_ID,
        externalOrderId: "pi_test_001",
        externalRefundId: "dp_sub_partial_1",
        fiatCents: 500,
        fiatCurrency: "USD",
      }),
    });
    const cbRes = await handlePaymentWebhook(db, null, cbAdapter, new Uint8Array(), new Headers());
    expect(cbRes.applied).toBe(true);
    expect(cbRes.orderStatus).toBe("CHARGEBACK");
    expect(state.subs.get(SUB_ID)?.status).toBe("CANCELLED");
    expect(state.subs.get(SUB_ID)?.remaining_atoms).toBe(0n);
    expect(state.wallets.get(TEST_ORG_ID)?.cash_atoms).toBe(4_000_000_000n);
  });

  test("symptom: finalizeCheckout overwrites live PENDING order to FAILED when post-PSP UPDATE payment_orders fails", async () => {
    const { db, state } = createInMemoryPaymentsDb({
      wallets: makeWallet(0n),
      failPostCheckoutUpdate: true,
    });

    await expect(
      createTopupOrder(db, makeStubAdapter(), {
        organizationId: TEST_ORG_ID,
        fiatCurrency: "USD",
        fiatAmountCents: 1000,
      }),
    ).rejects.toThrow("simulated post-checkout DB connection drop");
    expect(state.failedOrderStatusUpdates).toBe(0);
    expect([...state.orders.values()][0]?.status).toBe("PENDING");

    const { db: dbPspFail, state: statePspFail } = createInMemoryPaymentsDb({
      wallets: makeWallet(0n),
    });
    const failingAdapter = makeStubAdapter({
      createCheckout: async () => {
        throw new PaymentError("STRIPE_API_ERROR", "Stripe down", 502);
      },
    });
    await expect(
      createTopupOrder(dbPspFail, failingAdapter, {
        organizationId: TEST_ORG_ID,
        fiatCurrency: "USD",
        fiatAmountCents: 1000,
      }),
    ).rejects.toMatchObject({ code: "STRIPE_API_ERROR" });
    expect(statePspFail.failedOrderStatusUpdates).toBe(1);
    expect([...statePspFail.orders.values()][0]?.status).toBe("FAILED");
  });

  test("symptom: processSubscriptionRenewed drops externalInvoicePdfUrl and does not issue renewal invoice", async () => {
    const { db, state } = createInMemoryPaymentsDb({
      wallets: makeWallet(0n),
      subs: new Map([
        [
          SUB_ID,
          {
            id: SUB_ID,
            organization_id: TEST_ORG_ID,
            plan_id: PLAN_ID,
            status: "ACTIVE",
            allowance_atoms: 5_000_000_000n,
            remaining_atoms: 1_000_000_000n,
            reset_interval: "MONTHLY",
            external_subscription_id: "sub_renew_01",
            price_fiat_cents: 2000,
            price_fiat_currency: "USD",
          },
        ],
      ]),
    });

    const adapter = makeStubAdapter({
      verifyWebhook: async () => ({
        type: "subscription.renewed",
        provider: "stripe",
        externalSubscriptionId: "sub_renew_01",
        externalInvoiceId: "in_renew_pdf_01",
        periodStart: "2026-12-24T00:00:00.000Z",
        periodEnd: "2027-01-24T00:00:00.000Z",
        externalInvoicePdfUrl: "https://pay.stripe.com/invoices/in_renew_pdf_01.pdf",
      }),
    });

    const first = await handlePaymentWebhook(db, null, adapter, new Uint8Array(), new Headers());
    expect(first.applied).toBe(true);
    expect(first.subscriptionId).toBe(SUB_ID);
    expect(first.orderId).toBeTruthy();
    expect(first.invoiceId).toBeTruthy();
    expect(state.invoices).toHaveLength(1);
    expect(state.invoices[0]?.payment_order_id).toBe(first.orderId);
    expect(state.invoices[0]?.external_pdf_url).toBe(
      "https://pay.stripe.com/invoices/in_renew_pdf_01.pdf",
    );
    expect(state.invoices[0]?.amount_cents).toBe(2000);
    expect(state.invoices[0]?.currency).toBe("USD");
    expect(state.orders.get(first.orderId!)?.external_id).toBe("in_renew_pdf_01");

    const replay = await handlePaymentWebhook(db, null, adapter, new Uint8Array(), new Headers());
    expect(replay.applied).toBe(false);
    expect(state.invoices).toHaveLength(1);
  });

  test("symptom: issueInvoiceInTx collides on 8-char invoice_number prefix and aborts transaction with 23505", async () => {
    const { db, state } = createInMemoryPaymentsDb();
    const orderA = "aaaaaaaa-0000-4000-8111-111122223333";
    const orderB = "bbbbbbbb-0000-4000-8111-111122223333";

    const invA = await issueInvoiceInTx(
      db,
      { id: orderA, organization_id: TEST_ORG_ID, fiat_currency: "USD", fiat_amount_cents: 1000 },
      "202612",
      {},
      "https://pay.stripe.com/a.pdf",
    );
    const invB = await issueInvoiceInTx(
      db,
      { id: orderB, organization_id: TEST_ORG_ID, fiat_currency: "USD", fiat_amount_cents: 1000 },
      "202612",
      {},
      "https://pay.stripe.com/b.pdf",
    );

    expect(invA).not.toBe(invB);
    expect(state.invoices).toHaveLength(2);
    expect(state.invoices[0]?.invoice_number).toBe("INV-202612-8111111122223333");
    expect(state.invoices[1]?.invoice_number).toBe("INV-202612-BBBBBBBB000040008111111122223333");

    const replayA = await issueInvoiceInTx(
      db,
      { id: orderA, organization_id: TEST_ORG_ID, fiat_currency: "USD", fiat_amount_cents: 1000 },
      "202612",
    );
    expect(replayA).toBe(invA);
    expect(state.invoices).toHaveLength(2);
  });

  test("serializeRefundCompensation and deserializeRefundCompensation explicitly round-trip BigInt fields and stay wire-compatible", () => {
    const sample = {
      refundId: "77777777-7777-4777-8777-777777777777",
      reason: "customer requested refund",
      order: {
        id: TEST_ORDER_ID,
        kind: "TOPUP" as const,
        provider: "stripe" as const,
        organization_id: TEST_ORG_ID,
        external_id: "pi_codec_001",
        fiat_currency: "USD" as const,
        fiat_amount_cents: 1000,
      },
      fiatCents: 400,
      kind: "REFUND" as const,
      idempotencyKey: "refund-codec-001",
      creditAtoms: 4_000_000_000n,
      bonusCashClawbackAtoms: 123_456n,
      bonusClawbacks: [{ grantId: "88888888-8888-4888-8888-888888888888", atoms: 50_000n }],
      referralClawbacks: [
        {
          rewardId: "99999999-9999-4999-8999-999999999999",
          referrerOrgId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          grantId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          grantAtoms: 20_000n,
          cashAtoms: 10_000n,
        },
      ],
      subscriptionRevertState: {
        subscriptionId: SUB_ID,
        previousStatus: "ACTIVE" as const,
        priorRemainingAtoms: 999_999n,
      },
    };

    const raw = serializeRefundCompensation(sample);
    const parsedJson = JSON.parse(raw) as Record<string, unknown>;
    expect(parsedJson.creditAtoms).toBe("4000000000");
    expect(parsedJson.bonusCashClawbackAtoms).toBe("123456");
    expect(deserializeRefundCompensation(raw)).toEqual(sample);
  });

  for (const provider of ["alipay", "wechat", "epay"] as const) {
    for (const remaining of [0n, 1n, 2_000_000_000n, 5_000_000_000n]) {
      test(`symptom: ${provider} repurchase with ${remaining} atoms left reused a Stripe subscription and retained its external ID`, async () => {
        const repurchaseOrderId = "88888888-8888-4888-8888-888888888888";
        const { db, state } = createInMemoryPaymentsDb({
          wallets: makeWallet(0n),
          plans: new Map([
            [
              PLAN_ID,
              {
                id: PLAN_ID,
                code: "pro-monthly",
                name: "Pro Monthly",
                currency: "USD",
                billing_cycle: "MONTHLY",
                price_fiat_cents: 2000,
                price_fiat_currency: "CNY",
                allowance_atoms: "5000000000",
                reset_interval: "MONTHLY",
                stripe_price_id: "price_pro_monthly",
                enabled: true,
              },
            ],
          ]),
          subs: new Map([
            [
              SUB_ID,
              {
                id: SUB_ID,
                organization_id: TEST_ORG_ID,
                plan_id: PLAN_ID,
                status: "ACTIVE",
                allowance_atoms: 5_000_000_000n,
                remaining_atoms: remaining,
                reset_interval: "MONTHLY",
                external_subscription_id: "sub_stripe_old_01",
                price_fiat_cents: 2000,
                price_fiat_currency: "CNY",
              },
            ],
          ]),
          orders: new Map([
            [
              repurchaseOrderId,
              makeOrder({
                id: repurchaseOrderId,
                kind: "SUBSCRIPTION",
                plan_id: PLAN_ID,
                provider,
                external_id: null,
                fiat_currency: "CNY",
                fiat_amount_cents: 2000,
                credit_currency: "USD",
                credit_atoms: "0",
                status: "PENDING",
                paid_at: null,
              }),
            ],
          ]),
        });

        const adapter = makeStubAdapter({
          provider,
          verifyWebhook: async () => ({
            type: "order.paid",
            provider,
            orderId: repurchaseOrderId,
            externalId: `${provider}_trade_repurchase_01`,
            fiatCurrency: "CNY",
            fiatAmountCents: 2000,
          }),
        });

        const notify = () =>
          handlePaymentWebhook(db, null, adapter, new Uint8Array(), new Headers());

        const result = await notify();
        expect(result.applied).toBe(true);
        expect(result.orderStatus).toBe("PAID");
        expect(result.subscriptionId).toBeTruthy();
        expect(result.subscriptionId).not.toBe(SUB_ID);

        expect(state.invoices).toHaveLength(1);
        expect(state.subs.size).toBe(2);
        const priorSub = state.subs.get(SUB_ID);
        expect(priorSub?.status).toBe("EXPIRED");
        expect(priorSub?.remaining_atoms).toBe(0n);

        const newSub = state.subs.get(result.subscriptionId!);
        expect(newSub).toBeDefined();
        expect(newSub?.status).toBe("ACTIVE");
        expect(newSub?.plan_id).toBe(PLAN_ID);
        expect(newSub?.allowance_atoms).toBe(5_000_000_000n);
        expect(newSub?.remaining_atoms).toBe(5_000_000_000n);
        expect(newSub?.external_subscription_id).toBeNull();

        const expirations = state.walletTxs.filter((t) => t.kind === "SUBSCRIPTION_EXPIRE");
        expect(expirations).toHaveLength(remaining === 0n ? 0 : 1);
        if (remaining > 0n) {
          expect(expirations[0]?.sub_delta_atoms).toBe(-remaining);
          expect(expirations[0]?.subscription_id).toBe(SUB_ID);
        }
        expect(state.walletTxs).toHaveLength(expirations.length + 1);

        const grantTx = state.walletTxs.find(
          (t) => t.idempotency_key === `payment_order:${repurchaseOrderId}`,
        );
        expect(grantTx?.kind).toBe("SUBSCRIPTION_GRANT");
        expect(grantTx?.sub_delta_atoms).toBe(5_000_000_000n);
        expect(grantTx?.subscription_id).toBe(result.subscriptionId);

        const committed = structuredClone({
          subs: state.subs,
          invoices: state.invoices,
          walletTxs: state.walletTxs,
        });
        for (let retry = 0; retry < 2; retry++) {
          expect(await notify()).toMatchObject({
            applied: false,
            orderStatus: "PAID",
            invoiceId: result.invoiceId,
          });
          expect(state.subs).toEqual(committed.subs);
          expect(state.invoices).toEqual(committed.invoices);
          expect(state.walletTxs).toEqual(committed.walletTxs);
        }
      });
    }
  }
});
