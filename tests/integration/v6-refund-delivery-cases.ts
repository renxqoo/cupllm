import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { expireDueGrants, reconcileQuotaCache } from "@gateway/billing";
import { PaymentError, initiateOrderRefund } from "@gateway/payments";
import { createRandom } from "../support/random.ts";
import type { PaymentsR2Context } from "./v6-payments-r2-cases.ts";

export function registerRefundDeliveryCases(getCtx: () => PaymentsR2Context) {
  const notifications = [
    [700, 300, 700],
    [900, 300, 700, 900],
    [900, 700, 300, 700],
    [700, 900, 300, 900],
  ];
  for (let seed = 1; seed <= 8; seed++) {
    const random = createRandom(seed);
    const amounts = random.times(3, 6, () => random.int(2, 7248));
    notifications.push([amounts[0]!, ...random.shuffle([1, ...amounts, 7249, 7250])]);
  }
  for (const sequence of notifications) {
    test(`BV-12 property: Alipay refunds follow the prefix maximum and reject late manual claims (${sequence})`, async () => {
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
      const initial = (await redis.inspectOrgState(orgId))!.availAtoms;
      const late = Math.min(...sequence);
      const lateId = `refund_${order.id}_${late}`;
      let highest = 0;
      for (const cents of sequence) {
        const result = await notify({
          out_biz_no: `refund_${order.id}_${cents}`,
          refund_fee: (cents / 100).toFixed(2),
        });
        expect(result.applied).toBe(cents > highest);
        highest = Math.max(cents, highest);
        const credit = (BigInt(order.credit_atoms) * BigInt(highest)) / 7250n;
        expect((await redis.inspectOrgState(orgId))!.availAtoms).toBe(initial - credit);
      }
      await expect(notify({ out_biz_no: lateId, refund_fee: "4.00" })).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_CONFLICT",
        statusCode: 409,
      });
      const before = (await redis.inspectOrgState(orgId))!.availAtoms;
      await expect(
        initiateOrderRefund(db, redis, {
          paymentOrderId: order.id,
          provider: "alipay",
          fiatCents: late,
          kind: "REFUND",
          reason: "reconcile",
          externalRefundId: lateId,
          idempotencyKey: `manual:${order.id}`,
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT", statusCode: 409 });
      const [after] =
        await db`SELECT refunded_fiat_cents, refunded_credit_atoms::text FROM public.payment_orders WHERE id=${order.id}::uuid`;
      const expectedCents = Math.max(...sequence);
      expect(after.refunded_fiat_cents).toBe(expectedCents);
      const expectedCredit = (BigInt(order.credit_atoms) * BigInt(expectedCents)) / 7250n;
      expect(BigInt(after.refunded_credit_atoms)).toBe(expectedCredit);
      expect(before).toBe(initial - expectedCredit);
      expect((await redis.inspectOrgState(orgId))!.availAtoms).toBe(before);
      await assertConserved();
    });
  }

  async function paidOrder(fiatCurrency: "USD" | "CNY" = "USD", referrerOrgId?: string) {
    const { buildService, seedOrg, stripeEvent, getStripeRefundCalls } = getCtx();
    const svc = buildService();
    const { orgId, keyId } = await seedOrg("USD", referrerOrgId);
    const fiatAmountCents = fiatCurrency === "CNY" ? 7250 : 1000;
    const { order } = await svc.createTopupOrder("stripe", {
      organizationId: orgId,
      fiatCurrency,
      fiatAmountCents,
      bonusAtoms: 1000000000n,
    });
    const pi = "pi_commit_" + order.id;
    const event = stripeEvent("evt_" + pi, "checkout.session.completed", {
      id: order.external_id,
      payment_intent: pi,
      payment_status: "paid",
      amount_total: fiatAmountCents,
      currency: fiatCurrency.toLowerCase(),
      metadata: { order_id: order.id },
    });
    await svc.handleWebhook("stripe", event.raw, event.headers);
    const before = getStripeRefundCalls();
    return {
      order,
      orgId,
      keyId,
      pi,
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

  for (const type of ["refund.updated", "charge.dispute.created"]) {
    test.each([1, 499, 1000])(
      `property: ${type} for %i cents cannot debit a different order named in metadata`,
      async (amount) => {
        const { db, redis, stripeEvent, buildService, assertConserved } = getCtx();
        const target = await paidOrder();
        const other = await paidOrder();
        const svc = buildService();
        const notify = (orderId: string, payment = target.pi) => {
          const event = stripeEvent(`evt_${target.pi}`, type, {
            id: `external_${target.pi}`,
            status: "succeeded",
            amount,
            currency: "usd",
            payment_intent: payment,
            metadata: { order_id: orderId },
          });
          return svc.handleWebhook("stripe", event.raw, event.headers);
        };
        for (const payment of [target.pi, "pi_unmatched_" + target.order.id]) {
          const [conflict] = await Promise.allSettled([notify(other.order.id, payment)]);
          const [otherOrder] =
            await db`SELECT refunded_fiat_cents, status FROM public.payment_orders WHERE id = ${other.order.id}::uuid`;
          expect(otherOrder, payment).toEqual({ refunded_fiat_cents: 0, status: "PAID" });
          expect(conflict).toMatchObject({
            status: "rejected",
            reason: { code: "ORDER_MISMATCH", statusCode: 409 },
          });
        }
        const initial = 11_000_000_000n;
        for (const { orgId } of [other, target]) {
          expect((await redis.inspectOrgState(orgId))?.availAtoms).toBe(initial);
        }
        expect((await notify(target.order.id)).applied).toBe(true);
        expect((await notify(target.order.id)).applied).toBe(false);
        expect((await redis.inspectOrgState(target.orgId))?.availAtoms).toBe(
          initial - BigInt(amount) * 11_000_000n,
        );
        expect((await redis.inspectOrgState(other.orgId))?.availAtoms).toBe(initial);
        const refunds = await db`SELECT payment_order_id, fiat_cents FROM public.payment_refunds
        WHERE payment_order_id IN (${other.order.id}::uuid, ${target.order.id}::uuid)`;
        expect([...refunds]).toEqual([{ payment_order_id: target.order.id, fiat_cents: amount }]);
        await assertConserved();
      },
    );
  }

  const disputes: [number, number, number, bigint, boolean][] = [
    [0, 700, 200, 0n, false],
    [200, 100, 100, 0n, false],
    [100, 100, 100, 0n, false],
    [0, 700, 200, 950_000_000n, false],
    [0, 700, 200, 990_000_000n, false],
    [0, 700, 200, 990_000_000n, true],
  ];
  for (let seed = 1; seed <= 12; seed++) {
    const random = createRandom(seed);
    const prior = random.int(0, 1200);
    const dispute = random.int(1, 2700);
    const pending = random.int(1, 2400);
    const spent = BigInt(random.int(500_000_000, 999_999_999));
    disputes.push([prior, pending, dispute, spent, seed % 2 === 0]);
  }
  for (const [prior, pending, dispute, spent, expired] of disputes) {
    test(`property: rejected refund cannot distort a concurrent chargeback (prior=${prior}, pending=${pending}, dispute=${dispute}, spent=${spent}, expired=${expired})`, async () => {
      const {
        db,
        workerDb,
        redis,
        buildService,
        seedOrg,
        stripeEvent,
        settleOne,
        assertConserved,
      } = getCtx();
      const referrer = await seedOrg("USD");
      const { order, input, orgId, keyId, pi } = await paidOrder("CNY", referrer.orgId);
      expect(order.credit_atoms).toBe("10000000000");
      if (spent) {
        await settleOne(orgId, keyId, spent);
        await settleOne(referrer.orgId, referrer.keyId, spent);
      }
      if (expired) {
        await db`UPDATE public.wallet_grants SET expires_at = now() - interval '1 second' WHERE reference_id = ${order.id}`;
        expect((await expireDueGrants(workerDb, redis)).expiredGrantCount).toBe(2);
      }
      if (prior) {
        await initiateOrderRefund(db, redis, {
          ...input,
          idempotencyKey: `prior_${pi}`,
          externalRefundId: `re_prior_${pi}`,
          fiatCents: prior,
        });
      }
      const event = stripeEvent(`evt_dispute_${pi}`, "charge.dispute.created", {
        id: `dp_${pi}`,
        payment_intent: pi,
        amount: dispute,
        currency: "cny",
      });
      const svc = buildService();
      const notify = () => svc.handleWebhook("stripe", event.raw, event.headers);
      const request = {
        ...input,
        fiatCents: pending,
        adapter: {
          ...input.adapter,
          async refund(): Promise<never> {
            expect(await notify()).toMatchObject({ applied: true, orderStatus: "CHARGEBACK" });
            throw new PaymentError("STRIPE_API_ERROR", "Refund rejected", 400);
          },
        },
      };
      await expect(initiateOrderRefund(db, redis, request)).rejects.toMatchObject({
        code: "STRIPE_API_ERROR",
        statusCode: 400,
      });
      await expect(initiateOrderRefund(db, redis, request)).rejects.toMatchObject({
        code: "REFUND_ALREADY_FAILED",
      });
      expect((await notify()).applied).toBe(false);
      const [saved] = await db`
        SELECT o.status, o.refunded_fiat_cents, o.refunded_credit_atoms::text,
          w.cash_atoms::text, r.clawed_back_atoms::text, rw.cash_atoms::text AS referrer_cash,
          (SELECT sum(credit_atoms)::text FROM public.payment_refunds WHERE payment_order_id = o.id AND status = 'SUCCEEDED') AS credited,
          (SELECT sum(bonus_clawback_atoms)::text FROM public.payment_refunds WHERE payment_order_id = o.id AND status = 'SUCCEEDED') AS bonus
        FROM public.payment_orders o JOIN public.wallets w ON w.organization_id = o.organization_id
        JOIN public.referral_rewards r ON r.trigger_id = o.id::text
        JOIN public.wallets rw ON rw.organization_id = r.referrer_org_id
        WHERE o.id = ${order.id}::uuid`;
      const principal = (10_000_000_000n * BigInt(prior + dispute)) / 7250n;
      const recovered = (principal + 9n) / 10n;
      const unused = 1_000_000_000n - spent;
      const cashClawback = recovered > unused ? recovered - unused : 0n;
      const clawback = expired ? cashClawback : recovered;
      expect(saved).toEqual({
        status: "CHARGEBACK",
        refunded_fiat_cents: prior + dispute,
        refunded_credit_atoms: String(principal),
        cash_atoms: String(10_000_000_000n - principal - cashClawback),
        referrer_cash: String(-cashClawback),
        credited: String(principal),
        bonus: String(clawback),
        clawed_back_atoms: String(clawback),
      });
      const remaining = (expired ? 0n : 1_000_000_000n - spent) - clawback;
      expect((await redis.inspectOrgState(orgId))?.availAtoms).toBe(
        10_000_000_000n - principal + remaining,
      );
      expect(await redis.inspectOrgState(referrer.orgId)).toMatchObject({
        availAtoms: cashClawback ? 0n : remaining,
        frozenDebt: cashClawback > 0n,
      });
      await assertConserved();
    });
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
