import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { reconcileQuotaCache } from "@gateway/billing";
import { initiateOrderRefund } from "@gateway/payments";
import type { PaymentsR2Context } from "./v6-payments-r2-cases.ts";

export function registerRefundDeliveryCases(getCtx: () => PaymentsR2Context) {
  for (const sequence of [
    [1, 0, 1],
    [2, 0, 1, 2],
    [2, 1, 0, 1],
    [1, 2, 0, 2],
  ]) {
    test(`BV-12 late cumulative Alipay notification ${sequence} cannot be debited again manually`, async () => {
      const { seedOrg, buildService, signAlipayForm, redis, db, assertConserved } = getCtx();
      const { orgId } = await seedOrg("USD");
      const svc = buildService();
      const { order } = await svc.createTopupOrder("alipay", {
        organizationId: orgId,
        fiatCurrency: "CNY",
        fiatAmountCents: 7250,
      });
      const notify = (fields: Record<string, string>) =>
        svc.handleWebhook(
          "alipay",
          signAlipayForm({
            app_id: "2026000100020003",
            seller_id: "2088100000000001",
            out_trade_no: order.id,
            trade_no: `ali_${order.id}`,
            trade_status: "TRADE_SUCCESS",
            total_amount: "72.50",
            ...fields,
          }),
          new Headers(),
        );
      expect((await notify({})).applied).toBe(true);
      const amounts = ["3.00", "7.00", "9.00"];
      let highest = -1;
      for (const i of sequence) {
        const result = await notify({
          out_biz_no: `refund_${order.id}_${i}`,
          refund_fee: amounts[i]!,
        });
        expect(result.applied).toBe(i > highest);
        highest = Math.max(i, highest);
      }
      await expect(
        notify({ out_biz_no: `refund_${order.id}_0`, refund_fee: "4.00" }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT", statusCode: 409 });
      const before = (await redis.inspectOrgState(orgId))!.availAtoms;
      await expect(
        initiateOrderRefund(db, redis, {
          paymentOrderId: order.id,
          provider: "alipay",
          fiatCents: 300,
          kind: "REFUND",
          reason: "reconcile",
          externalRefundId: `refund_${order.id}_0`,
          idempotencyKey: `manual:${order.id}`,
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT", statusCode: 409 });
      const [after] =
        await db`SELECT refunded_fiat_cents FROM public.payment_orders WHERE id=${order.id}::uuid`;
      expect(after.refunded_fiat_cents).toBe(highest === 2 ? 900 : 700);
      expect((await redis.inspectOrgState(orgId))!.availAtoms).toBe(before);
      await assertConserved();
    });
  }

  async function paidOrder() {
    const { buildService, seedOrg, stripeEvent, getStripeRefundCalls } = getCtx();
    const svc = buildService();
    const { orgId } = await seedOrg("USD");
    const { order } = await svc.createTopupOrder("stripe", {
      organizationId: orgId,
      fiatCurrency: "USD",
      fiatAmountCents: 1000,
      bonusAtoms: 1000000000n,
    });
    const pi = "pi_commit_" + order.id;
    const event = stripeEvent("evt_" + pi, "checkout.session.completed", {
      id: order.external_id,
      payment_intent: pi,
      payment_status: "paid",
      amount_total: 1000,
      currency: "usd",
      metadata: { order_id: order.id },
    });
    await svc.handleWebhook("stripe", event.raw, event.headers);
    const before = getStripeRefundCalls();
    return {
      order,
      orgId,
      before,
      input: {
        paymentOrderId: order.id,
        fiatCents: 400,
        kind: "REFUND" as const,
        reason: "refund delivery",
        idempotencyKey: "idem-" + pi,
        adapter: svc.getAdapter("stripe"),
      },
    };
  }

  test.each(["succeeded", "pending"] as const)(
    "a post-commit Redis outage cannot strand a refund before the PSP returns %s",
    async (mode) => {
      const { db, workerDb, redis, getStripeRefundCalls, setStripeRefundMode, assertConserved } =
        getCtx();
      const { order, input, before } = await paidOrder();
      const unavailable = {
        ...redis,
        syncBalance: async () => {
          throw new Error("redis offline");
        },
      };
      setStripeRefundMode(mode);
      try {
        const result = await initiateOrderRefund(db, unavailable, input);
        expect(result.refundStatus).toBe(mode === "succeeded" ? "SUCCEEDED" : "PENDING");
        const retry = await initiateOrderRefund(db, redis, input);
        expect(retry).toMatchObject({
          applied: false,
          refundId: result.refundId,
          refundStatus: result.refundStatus,
        });
        expect(getStripeRefundCalls() - before).toBe(1);
        const [saved] =
          await db`SELECT refunded_fiat_cents FROM public.payment_orders WHERE id = ${order.id}::uuid`;
        expect(saved.refunded_fiat_cents).toBe(400);
        await reconcileQuotaCache(workerDb, redis);
        await assertConserved();
      } finally {
        setStripeRefundMode("succeeded");
      }
    },
  );

  test.each(["succeeded", "fail"] as const)(
    "lost commit reply before provider dispatch can resume a single refund and handle %s",
    async (mode) => {
      const { db, workerDb, redis, getStripeRefundCalls, setStripeRefundMode, assertConserved } =
        getCtx();
      const { order, orgId, input, before } = await paidOrder();
      const broken = new Proxy(db, {
        get(target, key) {
          if (key === "begin")
            return async (...args: Parameters<SQL["begin"]>) => {
              await target.begin(...args);
              throw new Error("lost commit reply");
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      setStripeRefundMode(mode);
      try {
        await expect(initiateOrderRefund(broken, redis, input)).rejects.toThrow(
          "lost commit reply",
        );
        expect(getStripeRefundCalls()).toBe(before);
        const [pending] =
          await db`SELECT status FROM public.payment_refunds WHERE payment_order_id = ${order.id}::uuid`;
        expect(pending.status).toBe("PENDING");
        const retry = initiateOrderRefund(db, redis, input);
        if (mode === "fail")
          await expect(retry).rejects.toMatchObject({ code: "STRIPE_API_ERROR" });
        else expect((await retry).refundStatus).toBe("SUCCEEDED");
        expect(getStripeRefundCalls() - before).toBe(1);
        const [saved] =
          await db`SELECT refunded_fiat_cents FROM public.payment_orders WHERE id = ${order.id}::uuid`;
        expect(saved.refunded_fiat_cents).toBe(mode === "fail" ? 0 : 400);
        await reconcileQuotaCache(workerDb, redis);
        expect((await redis.inspectOrgState(orgId))?.availAtoms).toBe(
          mode === "fail" ? 11000000000n : 6600000000n,
        );
        await assertConserved();
      } finally {
        setStripeRefundMode("succeeded");
      }
    },
  );

  test.each(["admin", "webhook"] as const)(
    "a manual external refund with its own admin key is not debited again when %s runs first",
    async (first) => {
      const { db, redis, buildService, stripeEvent, getStripeRefundCalls, assertConserved } =
        getCtx();
      const { order, input, orgId, before } = await paidOrder();
      const externalRefundId = "re_manual_" + order.id;
      const event = stripeEvent("evt_manual_" + order.id, "refund.updated", {
        id: externalRefundId,
        status: "succeeded",
        amount: 400,
        currency: "usd",
        payment_intent: "pi_commit_" + order.id,
      });
      const svc = buildService();
      const notify = () => svc.handleWebhook("stripe", event.raw, event.headers);
      const record = () => initiateOrderRefund(db, redis, { ...input, externalRefundId });
      if (first === "admin") await record();
      else await notify();
      await Promise.all([record(), notify(), record()]);
      const saved =
        await db`SELECT external_refund_id,fiat_cents FROM public.payment_refunds WHERE payment_order_id=${order.id}::uuid`;
      expect([...saved]).toEqual([{ external_refund_id: externalRefundId, fiat_cents: 400 }]);
      expect((await redis.inspectOrgState(orgId))?.availAtoms).toBe(6_600_000_000n);
      expect(getStripeRefundCalls()).toBe(before);
      await expect(
        initiateOrderRefund(db, redis, { ...input, externalRefundId: externalRefundId + "-other" }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
      await assertConserved();
    },
  );
}
