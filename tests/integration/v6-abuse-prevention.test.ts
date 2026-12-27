import {
  type QuotaGuard,
  auditBillingConservation,
  creditTopup,
  expireDueGrants,
  grantCredit,
  settleChargeBatch,
} from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { initiateOrderRefund } from "@gateway/payments";
import type { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type ConsoleGatewayHarness,
  expectJson,
  extractCookie,
  startConsoleGatewayHarness,
} from "./v6-console-test-harness.ts";
import { createApiKeyCache } from "../../apps/gateway/src/index.ts";
import { seedBillingOrg } from "./v6-test-infra.ts";

const USD = 1_000_000_000n;

let harness: ConsoleGatewayHarness;
let db: SQL;
let quotaGuard: QuotaGuard;
let modelId = "";
let sequence = 9_000;

beforeAll(async () => {
  harness = await startConsoleGatewayHarness({
    prefix: "/tmp/stg-abuse-",
    pgUser: "stg_abuse",
    dbName: "stg_abuse",
    redisPrefix: "abuse",
  });
  db = harness.db;
  quotaGuard = harness.quotaGuard;
  const [model] = await db<{ id: string }[]>`SELECT id FROM public.models LIMIT 1`;
  modelId = model!.id;
}, 60_000);

afterAll(async () => {
  await harness?.stop();
}, 30_000);

async function seedOrg() {
  return seedBillingOrg(db, ++sequence, "USD");
}

async function wallet(orgId: string) {
  const [row] = await db<{ cash: string; grants: string; frozen: boolean }[]>`
    SELECT w.cash_atoms::text AS cash, w.frozen_debt AS frozen,
      coalesce((SELECT sum(remaining_atoms) FROM public.wallet_grants g WHERE g.organization_id = w.organization_id), 0)::text AS grants
    FROM public.wallets w WHERE w.organization_id = ${orgId}::uuid
  `;
  return { cash: BigInt(row!.cash), grants: BigInt(row!.grants), frozen: row!.frozen };
}

async function seedPaidTopup(orgId: string, cashAtoms: bigint, bonusAtoms: bigint) {
  const orderId = fastUuidV7();
  await db`
    INSERT INTO public.payment_orders (
      id, organization_id, kind, provider, external_id, status, fiat_currency,
      fiat_amount_cents, credit_currency, credit_atoms, bonus_atoms, paid_at
    ) VALUES (
      ${orderId}::uuid, ${orgId}::uuid, 'TOPUP', 'stripe', ${`pi-${orderId}`}, 'PAID', 'USD',
      ${Number(cashAtoms / 10_000_000n)}, 'USD', ${`${cashAtoms}`}::bigint, ${`${bonusAtoms}`}::bigint, now()
    )
  `;
  await creditTopup(db, quotaGuard, {
    organizationId: orgId,
    cashAtoms,
    bonusAtoms,
    idempotencyKey: `payment_order:${orderId}`,
    referenceType: "payment_order",
    referenceId: orderId,
  });
  return orderId;
}

async function seedReferralReward(
  referrerOrgId: string,
  refereeOrgId: string,
  orderId: string,
  rewardAtoms: bigint,
) {
  const grant = await grantCredit(db, quotaGuard, {
    organizationId: referrerOrgId,
    source: "REFERRAL_REWARD",
    amountAtoms: rewardAtoms,
    idempotencyKey: `referral:${orderId}`,
    referenceId: orderId,
  });
  await db`
    INSERT INTO public.referral_rewards (
      referrer_org_id, referee_org_id, trigger_type, trigger_id, currency, reward_atoms, wallet_grant_id
    ) VALUES (
      ${referrerOrgId}::uuid, ${refereeOrgId}::uuid, 'FIRST_TOPUP', ${orderId}, 'USD',
      ${`${rewardAtoms}`}::bigint, ${grant.grantId!}::uuid
    )
  `;
}

async function spend(org: { orgId: string; keyId: string }, atoms: bigint) {
  const result = await settleChargeBatch(db, [
    {
      requestId: fastUuidV7(),
      organizationId: org.orgId,
      apiKeyId: org.keyId,
      modelId,
      operation: "chat",
      status: "SETTLED",
      customerCurrency: "USD",
      customerCostAtoms: atoms,
    },
  ]);
  expect(result.items[0]).toMatchObject({ status: "COMMITTED" });
  await quotaGuard.syncBalance(result.orgSnapshots.get(org.orgId)!);
}

function refund(orderId: string, fiatCents: number, kind: "REFUND" | "CHARGEBACK") {
  return initiateOrderRefund(db, quotaGuard, {
    paymentOrderId: orderId,
    provider: "stripe",
    externalRefundId: `re-${orderId}-${kind}-${fiatCents}`,
    kind,
    fiatCents,
    reason: "abuse regression",
  });
}

async function setSettings(body: Record<string, unknown>) {
  await expectJson(await harness.adminReq("PATCH", "/admin/v1/settings", body), 200);
}

async function register(email: string) {
  const response = await harness.clientReq("POST", "/api/v1/auth/register", undefined, {
    email,
    password: "AbusePassword123!",
    name: "Abuse Tester",
    settlement_currency: "USD",
  });
  const cookie = extractCookie(response, "stg_client_session");
  const body = await expectJson<{ organization: { id: string } }>(response, 201);
  return { orgId: body.organization.id, cookie };
}

async function verifyEmail(email: string, cookie: string) {
  await expectJson(
    await harness.clientReq("POST", "/api/v1/auth/verify-email/request", cookie, {}),
    202,
  );
  const [mail] = await db<{ token: string }[]>`
    SELECT payload->>'verify_token' AS token FROM public.mail_jobs
    WHERE template = 'EMAIL_VERIFY' AND recipient_email = ${email}
    ORDER BY created_at DESC LIMIT 1
  `;
  return harness.clientReq("POST", "/api/v1/auth/verify-email/confirm", undefined, {
    token: mail!.token,
  });
}

describe("refunds recover promotional credit that was already spent", () => {
  test.each([0n, 1n, 7n, 19n, 20n])(
    "expiry of unused credit must not forgive %s spent USD of a bonus or referral",
    async (spent) => {
      const [customer, referrer] = [await seedOrg(), await seedOrg()];
      const order = await seedPaidTopup(customer.orgId, 100n * USD, 20n * USD);
      await seedReferralReward(referrer.orgId, customer.orgId, order, 20n * USD);
      if (spent > 0n) {
        await spend(customer, spent * USD);
        await spend(referrer, spent * USD);
      }
      await db`UPDATE public.wallet_grants SET expires_at = now() + interval '1 minute'
        WHERE reference_id = ${order}`;
      await expireDueGrants(db, quotaGuard, Date.now() + 120_000);
      expect((await wallet(customer.orgId)).grants).toBe(0n);
      expect((await wallet(referrer.orgId)).grants).toBe(0n);
      const first = await refund(order, 3_000, "REFUND");
      const last = await refund(order, 7_000, "CHARGEBACK");
      expect(first.bonusClawbackAtoms + last.bonusClawbackAtoms).toBe(spent * USD);
      expect(first.referralClawbackAtoms + last.referralClawbackAtoms).toBe(spent * USD);
      for (const org of [customer, referrer]) {
        expect(await wallet(org.orgId)).toEqual({
          cash: -spent * USD,
          grants: 0n,
          frozen: spent > 0n,
        });
      }
      expect((await auditBillingConservation(db, quotaGuard)).violations).toEqual([]);
    },
  );

  test.each([0n, 10n, 20n])(
    "recovering %s USD of spent bonus must not reduce the principal eligible for overdraft",
    async (bonus) => {
      const org = await seedOrg();
      const order = await seedPaidTopup(org.orgId, 100n * USD, bonus * USD);
      if (bonus > 0n) await spend(org, bonus * USD);
      await refund(order, 8_333, "REFUND");
      const [key] = await db<
        { key_hash: string }[]
      >`SELECT key_hash FROM public.api_keys WHERE id = ${org.keyId}::uuid`;
      const read = (days: number) =>
        createApiKeyCache(db, { topupHoldDays: () => days }).get(key!.key_hash);
      expect((await read(0))?.orgOverdraft.maturedTopupAtoms).toBe(16_670_000_000n);
      expect((await read(7))?.orgOverdraft.maturedTopupAtoms).toBe(0n);
    },
  );

  test("symptom: a customer spends a top-up bonus and still withdraws the whole payment", async () => {
    const org = await seedOrg();
    const orderId = await seedPaidTopup(org.orgId, 100n * USD, 20n * USD);
    await spend(org, 20n * USD);
    expect(await wallet(org.orgId)).toEqual({ cash: 100n * USD, grants: 0n, frozen: false });

    await expect(refund(orderId, 10_000, "REFUND")).rejects.toMatchObject({
      code: "INSUFFICIENT_CASH_FOR_REFUND",
    });
    expect((await wallet(org.orgId)).cash).toBe(100n * USD);

    const allowed = await refund(orderId, 8_333, "REFUND");
    expect(allowed.creditAtoms).toBe(83_330_000_000n);
    expect(allowed.bonusClawbackAtoms).toBe(16_666_000_000n);
    expect((await wallet(org.orgId)).cash).toBe(4_000_000n);
    expect((await auditBillingConservation(db, quotaGuard)).violations).toEqual([]);
  });

  test("symptom: a chargeback forgives the spent bonus instead of recording it as debt", async () => {
    const org = await seedOrg();
    const orderId = await seedPaidTopup(org.orgId, 100n * USD, 20n * USD);
    await spend(org, 20n * USD);
    const result = await refund(orderId, 10_000, "CHARGEBACK");
    expect(result.bonusClawbackAtoms).toBe(20n * USD);
    expect(await wallet(org.orgId)).toEqual({ cash: -20n * USD, grants: 0n, frozen: true });
    expect((await auditBillingConservation(db, quotaGuard)).violations).toEqual([]);
  });

  test("symptom: a referrer keeps a spent reward after the referred payment is refunded", async () => {
    const [referrer, referee] = [await seedOrg(), await seedOrg()];
    const orderId = await seedPaidTopup(referee.orgId, 100n * USD, 0n);
    await seedReferralReward(referrer.orgId, referee.orgId, orderId, 10n * USD);
    await spend(referrer, 7n * USD);

    const result = await refund(orderId, 10_000, "REFUND");
    expect(result.referralClawbackAtoms).toBe(10n * USD);
    expect(await wallet(referrer.orgId)).toEqual({ cash: -7n * USD, grants: 0n, frozen: true });
    expect(await wallet(referee.orgId)).toEqual({ cash: 0n, grants: 0n, frozen: false });
    expect((await auditBillingConservation(db, quotaGuard)).violations).toEqual([]);
  });

  test("partial refunds never claw back more than the bonus that was granted", async () => {
    const org = await seedOrg();
    const orderId = await seedPaidTopup(org.orgId, 10n * USD, 1n);
    const parts = [];
    for (const cents of [300, 301, 399]) parts.push(await refund(orderId, cents, "REFUND"));
    expect(parts.reduce((sum, part) => sum + part.bonusClawbackAtoms, 0n)).toBe(1n);
    expect(await wallet(org.orgId)).toEqual({ cash: 0n, grants: 0n, frozen: false });
  });
});

describe("signup bonus", () => {
  test("symptom: an unverified registration can spend the signup bonus", async () => {
    await setSettings({ signup_bonus_usd_atoms: `${USD}`, signup_bonus_ip_daily_limit: 100 });
    const email = `bonus-${fastUuidV7()}@example.com`;
    const { orgId, cookie } = await register(email);
    expect((await wallet(orgId)).grants).toBe(0n);

    await expectJson(await verifyEmail(email, cookie), 200);
    expect((await wallet(orgId)).grants).toBe(USD);
    expect((await quotaGuard.inspectOrgState(orgId))?.availAtoms).toBe(USD);
  });

  test("operators can grant the bonus at registration without waiting for verification", async () => {
    await setSettings({
      signup_bonus_usd_atoms: `${USD}`,
      signup_bonus_requires_verified_email: false,
      signup_bonus_ip_daily_limit: 100,
    });
    const email = `eager-${fastUuidV7()}@example.com`;
    const { orgId, cookie } = await register(email);
    expect((await wallet(orgId)).grants).toBe(USD);
    await setSettings({ signup_bonus_requires_verified_email: true });
    await expectJson(await verifyEmail(email, cookie), 200);
    expect((await wallet(orgId)).grants).toBe(USD);
  });

  test("symptom: one address can farm an unlimited number of signup bonuses", async () => {
    await setSettings({ signup_bonus_usd_atoms: `${USD}`, signup_bonus_ip_daily_limit: 1_000 });
    const [prior] = await db<{ used: number }[]>`
      SELECT count(*)::int AS used FROM public.wallet_grants WHERE source = 'SIGNUP_BONUS'
    `;
    await setSettings({ signup_bonus_ip_daily_limit: prior!.used + 1 });
    const granted: bigint[] = [];
    for (let index = 0; index < 2; index++) {
      const email = `farm-${index}-${fastUuidV7()}@example.com`;
      const { orgId, cookie } = await register(email);
      await expectJson(await verifyEmail(email, cookie), 200);
      granted.push((await wallet(orgId)).grants);
    }
    expect(granted).toEqual([USD, 0n]);
  });
});

describe("billing policy settings", () => {
  const readSettings = async () => {
    const response = await harness.adminReq("GET", "/admin/v1/settings");
    return ((await response.json()) as { settings: Record<string, unknown> }).settings;
  };

  test("accepts values within range and records who changed them", async () => {
    const input = {
      reservation_input_safety_bps: 15_000,
      reservation_min_output_tokens: 256,
      unpaid_org_max_concurrency: 5,
      unpaid_org_strict_input: false,
      reservation_cache_mode: "on",
      overdraft_limit_by_currency: { USD: "500000000", CNY: "3500000000" },
      overdraft_topup_ratio_bps: 1_500,
      overdraft_daily_new_debt_limit_usd_atoms: "0",
    };
    await setSettings(input);
    expect(await readSettings()).toMatchObject(input);
    const [audit] = await db<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM public.admin_audit_logs
      WHERE action = 'settings.update' ORDER BY created_at DESC, id DESC LIMIT 1
    `;
    expect(audit!.payload).toEqual(input);
  });

  test.each([
    ["reservation_input_safety_bps", 9_999],
    ["reservation_input_safety_bps", 30_001],
    ["reservation_min_output_tokens", 15],
    ["unpaid_org_max_concurrency", 1_001],
    ["unpaid_org_strict_input", "yes"],
    ["overdraft_limit_by_currency", { USD: "11000000000" }],
    ["overdraft_topup_ratio_bps", 5_001],
    ["overdraft_topup_hold_days", 181],
    ["overdraft_daily_new_debt_limit_usd_atoms", "10000000000001"],
    ["reservation_cache_mode", "enabled"],
  ])("rejects %s = %p and keeps the stored settings", async (key, value) => {
    const before = await readSettings();
    await expectJson(await harness.adminReq("PATCH", "/admin/v1/settings", { [key]: value }), 400);
    expect(await readSettings()).toEqual(before);
  });
});

describe("an organization's own overdraft limit", () => {
  const update = async (orgId: string, value: string | null) =>
    harness.adminReq("PATCH", `/admin/v1/orgs/${orgId}`, { overdraft_limit_atoms: value });
  const shown = async (orgId: string) => {
    const response = await harness.adminReq("GET", `/admin/v1/orgs/${orgId}/detail`);
    return ((await response.json()) as { organization: Record<string, unknown> }).organization
      .overdraft_limit_atoms;
  };

  test("can be set, forbidden and inherited again", async () => {
    const { orgId } = await seedOrg();
    expect(await shown(orgId)).toBeNull();
    for (const value of ["2000000000", "0", null]) {
      await expectJson(await update(orgId, value), 200);
      expect(await shown(orgId)).toBe(value);
    }
  });

  test("cannot exceed 10 USD", async () => {
    const { orgId } = await seedOrg();
    await expectJson(await update(orgId, "10000000000"), 200);
    await expectJson(await update(orgId, "10000000001"), 400);
    expect(await shown(orgId)).toBe("10000000000");
  });
});
