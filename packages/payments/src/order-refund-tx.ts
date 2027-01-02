import {
  type LockedWallet,
  type QuotaGuard,
  type WalletDeltaOptions,
  applyWalletDeltaInTx,
  bumpWalletVersionInTx,
  ceilProportion,
  minBig,
  singleGrantBreakdown,
  toBigInt,
} from "@gateway/billing";
import type {
  PaymentOrderStatus,
  PaymentRefundKind,
  PaymentRefundStatus,
  SubscriptionStatus,
  WalletTransactionGrantBreakdownItem,
} from "@gateway/db";
import type { SQL } from "bun";
import { RelockRetryError, withLockedWallets } from "./db-locks.ts";
import type { OrderRow } from "./order-checkout.ts";
import { failPayment } from "./types.ts";

export type ReferralRewardRow = {
  id: string;
  referrer_org_id: string;
  reward_atoms: string;
  clawed_back_atoms: string;
  wallet_grant_id: string;
};

type LockedGrantRow = {
  id: string;
  remaining_atoms: string;
  expired: boolean;
};

export type BonusClawbackEntry = {
  grantId: string;
  atoms: bigint;
};

export type ReferralClawbackEntry = {
  rewardId: string;
  referrerOrgId: string;
  grantId: string;
  grantAtoms: bigint;
  cashAtoms: bigint;
};

export type SubscriptionRevertState = {
  subscriptionId: string;
  previousStatus: SubscriptionStatus;
  priorRemainingAtoms: bigint;
};

export type PendingRefundCompensation = {
  refundId: string;
  order: Pick<
    OrderRow,
    | "id"
    | "kind"
    | "provider"
    | "organization_id"
    | "external_id"
    | "fiat_currency"
    | "fiat_amount_cents"
  >;
  reason: string;
  fiatCents: number;
  kind: PaymentRefundKind;
  idempotencyKey: string;
  creditAtoms: bigint;
  bonusCashClawbackAtoms: bigint;
  bonusClawbacks: readonly BonusClawbackEntry[];
  referralClawbacks: readonly ReferralClawbackEntry[];
  subscriptionRevertState?: SubscriptionRevertState | undefined;
};

export async function voidIssuedInvoiceInTx(
  tx: SQL,
  orderId: string,
  orderStatus: PaymentOrderStatus,
): Promise<boolean> {
  if (orderStatus !== "REFUNDED" && orderStatus !== "CHARGEBACK") return false;
  const rows: { id: string }[] =
    await tx`UPDATE public.invoices SET status = 'VOID' WHERE payment_order_id = ${orderId}::uuid AND status = 'ISSUED' RETURNING id`;
  return rows.length > 0;
}

function adjustGrantRemainingInTx(tx: SQL, grantId: string, deltaAtoms: bigint) {
  return tx`UPDATE public.wallet_grants SET remaining_atoms = remaining_atoms + ${`${deltaAtoms}`}::bigint WHERE id = ${grantId}::uuid`;
}

async function isLiveGrantInTx(tx: SQL, grantId: string): Promise<boolean> {
  const [grantRow]: { expired_at: unknown; expired: boolean }[] =
    await tx`SELECT id, expired_at, (expires_at IS NOT NULL AND expires_at <= now()) AS expired FROM public.wallet_grants WHERE id = ${grantId}::uuid FOR UPDATE`;
  return Boolean(grantRow && grantRow.expired_at === null && !grantRow.expired);
}

async function adjustReferralClawbackInTx(
  tx: SQL,
  referrerWallet: LockedWallet,
  entry: Pick<ReferralClawbackEntry, "rewardId" | "grantId">,
  idempotencyKey: string,
  grantDeltaAtoms: bigint,
  cashDeltaAtoms: bigint,
): Promise<void> {
  if (grantDeltaAtoms !== 0n) await adjustGrantRemainingInTx(tx, entry.grantId, grantDeltaAtoms);
  await tx`UPDATE public.referral_rewards SET clawed_back_atoms = clawed_back_atoms - ${`${grantDeltaAtoms + cashDeltaAtoms}`}::bigint WHERE id = ${entry.rewardId}::uuid`;
  await applyWalletDeltaInTx(
    tx,
    referrerWallet,
    idempotencyKey,
    "REFERRAL_CLAWBACK",
    [0n, grantDeltaAtoms, cashDeltaAtoms],
    {
      grantBreakdown:
        grantDeltaAtoms !== 0n ? singleGrantBreakdown(entry.grantId, grantDeltaAtoms) : [],
      reference: ["referral_reward", entry.rewardId],
    },
  );
}

function refundedPrincipal(creditAtoms: bigint, fiatCents: number, orderCents: number) {
  return (creditAtoms * BigInt(fiatCents)) / BigInt(orderCents);
}

function remainingClawback(
  creditedAtoms: bigint,
  alreadyClawedAtoms: bigint,
  refundedCreditAtoms: bigint,
  orderCreditAtoms: bigint,
): bigint {
  const due = ceilProportion(creditedAtoms, refundedCreditAtoms, orderCreditAtoms);
  return due > alreadyClawedAtoms ? due - alreadyClawedAtoms : 0n;
}

async function planGrantRecovery(
  tx: SQL,
  organizationId: string,
  grants: readonly LockedGrantRow[],
  dueAtoms: bigint,
): Promise<{ clawbacks: BonusClawbackEntry[]; grantAtoms: bigint; cashAtoms: bigint }> {
  const clawbacks: BonusClawbackEntry[] = [];
  if (!grants.length || dueAtoms === 0n) return { clawbacks, grantAtoms: 0n, cashAtoms: 0n };
  const expired = grants.filter((grant) => grant.expired);
  if (expired.length) {
    const [removed] = await tx<{ atoms: string }[]>`
      SELECT coalesce(-sum((entry->>'delta_atoms')::bigint), 0)::text AS atoms
      FROM public.wallet_transactions t
      CROSS JOIN LATERAL jsonb_array_elements(t.grant_breakdown) entry
      WHERE t.organization_id = ${organizationId}::uuid
        AND entry->>'grant_id' = ANY(${tx.array(
          expired.map(({ id }) => id),
          "TEXT",
        )})
        AND (t.kind = 'GRANT_EXPIRE' OR (
          t.kind IN ('REFUND', 'CHARGEBACK') AND t.reference_type IN ('payment_refund', 'payment_refund_revert')
          AND EXISTS (
            SELECT 1 FROM public.payment_refunds r WHERE r.id::text = t.reference_id AND r.status = 'FAILED'
          )
        ))
    `;
    const unused = expired.reduce(
      (sum, grant) => sum + toBigInt(grant.remaining_atoms, "remaining_atoms"),
      toBigInt(removed!.atoms, "expired_atoms"),
    );
    dueAtoms -= minBig(dueAtoms, unused);
  }
  let grantAtoms = 0n;
  for (const grant of grants) {
    if (grant.expired) continue;
    const atoms = minBig(toBigInt(grant.remaining_atoms, "remaining_atoms"), dueAtoms);
    if (atoms <= 0n) continue;
    dueAtoms -= atoms;
    grantAtoms += atoms;
    clawbacks.push({ grantId: grant.id, atoms });
  }
  return { clawbacks, grantAtoms, cashAtoms: dueAtoms };
}

function lockBonusGrants(tx: SQL, order: Pick<OrderRow, "organization_id" | "id">) {
  return tx<LockedGrantRow[]>`
    SELECT id, remaining_atoms::text,
      (expired_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= now())) AS expired
    FROM public.wallet_grants
    WHERE organization_id = ${order.organization_id}::uuid AND source = 'TOPUP_BONUS'
      AND reference_id = ${order.id}
    ORDER BY id ASC FOR UPDATE`;
}

async function planBonusClawbackInTx(
  tx: SQL,
  order: OrderRow,
  nextRefundedCreditAtoms: bigint,
): Promise<{ clawbacks: BonusClawbackEntry[]; grantAtoms: bigint; cashAtoms: bigint }> {
  const bonusAtoms = toBigInt(order.bonus_atoms, "bonus_atoms");
  if (bonusAtoms <= 0n) return { clawbacks: [], grantAtoms: 0n, cashAtoms: 0n };
  const [clawed]: { atoms: string }[] =
    await tx`SELECT coalesce(sum(bonus_clawback_atoms), 0)::text AS atoms FROM public.payment_refunds WHERE payment_order_id = ${order.id}::uuid AND status <> 'FAILED'`;
  const dueAtoms = remainingClawback(
    bonusAtoms,
    toBigInt(clawed!.atoms, "bonus_clawback_atoms"),
    nextRefundedCreditAtoms,
    toBigInt(order.credit_atoms, "credit_atoms"),
  );
  const grants = await lockBonusGrants(tx, order);
  return planGrantRecovery(tx, order.organization_id, grants, dueAtoms);
}

async function clawBackReferralsInTx(
  tx: SQL,
  params: {
    referralRewards: readonly ReferralRewardRow[];
    lockedWallets: Map<string, LockedWallet>;
    transactionKey: string;
    nextRefundedCreditAtoms: bigint;
    orderCreditAtoms: bigint;
  },
): Promise<ReferralClawbackEntry[]> {
  const entries: ReferralClawbackEntry[] = [];
  for (const reward of params.referralRewards) {
    const dueAtoms = remainingClawback(
      toBigInt(reward.reward_atoms, "reward_atoms"),
      toBigInt(reward.clawed_back_atoms, "clawed_back_atoms"),
      params.nextRefundedCreditAtoms,
      params.orderCreditAtoms,
    );
    if (dueAtoms <= 0n) continue;
    const [grant]: LockedGrantRow[] =
      await tx`SELECT id, remaining_atoms::text, (expired_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= now())) AS expired FROM public.wallet_grants WHERE id = ${reward.wallet_grant_id}::uuid FOR UPDATE`;
    if (!grant) continue;
    const { grantAtoms, cashAtoms } = await planGrantRecovery(
      tx,
      reward.referrer_org_id,
      [grant],
      dueAtoms,
    );
    if (grantAtoms + cashAtoms <= 0n) continue;
    const entry: ReferralClawbackEntry = {
      rewardId: reward.id,
      referrerOrgId: reward.referrer_org_id,
      grantId: grant.id,
      grantAtoms,
      cashAtoms,
    };
    await adjustReferralClawbackInTx(
      tx,
      params.lockedWallets.get(reward.referrer_org_id)!,
      entry,
      `${params.transactionKey}:ref:${reward.id}`,
      -grantAtoms,
      -cashAtoms,
    );
    entries.push(entry);
  }
  return entries;
}

export async function applyTopupRefundInTx(
  tx: SQL,
  params: {
    order: OrderRow;
    fiatCents: number;
    kind: PaymentRefundKind;
    requireFunds: boolean;
    transactionKey: string;
    refundReference: readonly [string, string];
    previousRefundedCreditAtoms: bigint;
    refereeWallet: LockedWallet;
    lockedWallets: Map<string, LockedWallet>;
    referralRewards: readonly ReferralRewardRow[];
  },
): Promise<{
  creditAtoms: bigint;
  bonusClawbackAtoms: bigint;
  bonusCashClawbackAtoms: bigint;
  nextRefundedCreditAtoms: bigint;
  bonusClawbacks: BonusClawbackEntry[];
  referralClawbacks: ReferralClawbackEntry[];
}> {
  const { order, refereeWallet } = params;
  const orderCreditAtoms = toBigInt(order.credit_atoms, "credit_atoms");
  const target = refundedPrincipal(
    orderCreditAtoms,
    order.refunded_fiat_cents + params.fiatCents,
    order.fiat_amount_cents,
  );
  const creditAtoms =
    target > params.previousRefundedCreditAtoms ? target - params.previousRefundedCreditAtoms : 0n;
  const nextRefundedCreditAtoms = params.previousRefundedCreditAtoms + creditAtoms;
  if (nextRefundedCreditAtoms > orderCreditAtoms) {
    failPayment("REFUND_EXCEEDS_ORDER", "Refund exceeds order", 409);
  }
  const bonus = await planBonusClawbackInTx(tx, order, nextRefundedCreditAtoms);
  const cashAtoms = creditAtoms + bonus.cashAtoms;
  if (params.requireFunds && refereeWallet.cashAtoms < cashAtoms) {
    failPayment("INSUFFICIENT_CASH_FOR_REFUND", "Insufficient cash balance", 409);
  }
  const grantBreakdown: WalletTransactionGrantBreakdownItem[] = [];
  for (const { grantId, atoms } of bonus.clawbacks) {
    await adjustGrantRemainingInTx(tx, grantId, -atoms);
    grantBreakdown.push({ grant_id: grantId, delta_atoms: `${-atoms}` });
  }
  await applyWalletDeltaInTx(
    tx,
    refereeWallet,
    params.transactionKey,
    params.kind,
    [0n, -bonus.grantAtoms, -cashAtoms],
    { grantBreakdown, reference: params.refundReference },
  );
  return {
    creditAtoms,
    bonusClawbackAtoms: bonus.grantAtoms + bonus.cashAtoms,
    bonusCashClawbackAtoms: bonus.cashAtoms,
    nextRefundedCreditAtoms,
    bonusClawbacks: bonus.clawbacks,
    referralClawbacks: await clawBackReferralsInTx(tx, {
      referralRewards: params.referralRewards,
      lockedWallets: params.lockedWallets,
      transactionKey: params.transactionKey,
      nextRefundedCreditAtoms,
      orderCreditAtoms,
    }),
  };
}

export async function applySubscriptionRefundInTx(
  tx: SQL,
  params: {
    order: OrderRow;
    fiatCents: number;
    kind: PaymentRefundKind;
    requireFunds: boolean;
    transactionKey: string;
    refundReference: readonly [string, string];
    refereeWallet: LockedWallet;
  },
): Promise<{
  creditAtoms: bigint;
  subscriptionRevertState?: SubscriptionRevertState | undefined;
}> {
  const { order, refereeWallet } = params;
  if (params.kind === "REFUND" && params.fiatCents !== order.fiat_amount_cents) {
    failPayment(
      "PARTIAL_SUBSCRIPTION_REFUND_UNSUPPORTED",
      "Subscription refunds must be for the full order amount",
      400,
    );
  }
  const [subscription] = await tx<
    {
      id: string;
      status: SubscriptionStatus;
      remaining_atoms: string;
      start_version: string;
    }[]
  >`
    SELECT s.id, s.status, s.remaining_atoms::text, t.balance_version::text AS start_version
    FROM public.wallet_transactions t
    JOIN public.subscriptions s ON s.id = t.subscription_id AND s.organization_id = t.organization_id
    WHERE t.organization_id = ${order.organization_id}::uuid
      AND t.kind IN ('SUBSCRIPTION_GRANT', 'SUBSCRIPTION_RESET')
      AND (t.reference_type = 'payment_order' AND t.reference_id = ${order.id}
        OR t.idempotency_key = ${order.external_id ? `sub_renew:${order.provider}:${order.external_id}` : null})
    FOR UPDATE OF s
  `;
  if (!subscription)
    failPayment("INVALID_STATE", "Subscription order has no linked allowance", 409);

  const [period] = await tx<{ net_atoms: string; renewed: boolean }[]>`
    WITH entries AS (
      SELECT balance_version, sub_delta_atoms,
        kind = 'SUBSCRIPTION_RESET' AND
          (reference_type = 'payment_order' OR starts_with(idempotency_key, 'sub_renew:')) AS renewal
      FROM public.wallet_transactions
      WHERE organization_id = ${order.organization_id}::uuid
        AND subscription_id = ${subscription.id}::uuid
        AND balance_version >= ${subscription.start_version}::bigint
        AND kind IN ('SUBSCRIPTION_GRANT', 'SUBSCRIPTION_RESET', 'SUBSCRIPTION_EXPIRE')
    ), boundary AS (
      SELECT min(balance_version) AS next_version FROM entries
      WHERE renewal AND balance_version > ${subscription.start_version}::bigint
    )
    SELECT sum(sub_delta_atoms)::text AS net_atoms, next_version IS NOT NULL AS renewed
    FROM entries CROSS JOIN boundary
    WHERE next_version IS NULL OR balance_version < next_version
    GROUP BY next_version
  `;
  if (!period) failPayment("INVALID_STATE", "Missing subscription ledger period", 409);
  const isCurrentLivePeriod =
    !period.renewed && (subscription.status === "ACTIVE" || subscription.status === "PAST_DUE");
  const priorRemainingAtoms = isCurrentLivePeriod
    ? toBigInt(subscription.remaining_atoms, "remaining_atoms")
    : 0n;
  const consumedAtoms = toBigInt(period.net_atoms, "net_atoms") - priorRemainingAtoms;
  if (consumedAtoms < 0n) failPayment("INVALID_STATE", "Inconsistent subscription allowance", 409);
  if (params.requireFunds && refereeWallet.cashAtoms < consumedAtoms) {
    failPayment("INSUFFICIENT_CASH_FOR_REFUND", "Insufficient cash balance", 409);
  }
  let subscriptionRevertState: SubscriptionRevertState | undefined;
  if (isCurrentLivePeriod) {
    subscriptionRevertState = {
      subscriptionId: subscription.id,
      previousStatus: subscription.status,
      priorRemainingAtoms,
    };
    await tx`UPDATE public.subscriptions SET status = 'CANCELLED', remaining_atoms = 0, updated_at = now() WHERE id = ${subscription.id}::uuid`;
    const subDeltaOptions: WalletDeltaOptions = {
      subscriptionId: subscription.id,
      reference: params.refundReference,
      skipWalletUpdate: consumedAtoms > 0n,
    };
    if (priorRemainingAtoms > 0n) {
      await applyWalletDeltaInTx(
        tx,
        refereeWallet,
        `${params.transactionKey}:sub`,
        "SUBSCRIPTION_EXPIRE",
        [-priorRemainingAtoms, 0n, 0n],
        subDeltaOptions,
      );
    }
  }
  if (consumedAtoms > 0n || priorRemainingAtoms === 0n) {
    await applyWalletDeltaInTx(
      tx,
      refereeWallet,
      params.transactionKey,
      params.kind,
      [0n, 0n, -consumedAtoms],
      { reference: params.refundReference },
    );
  }
  return { creditAtoms: consumedAtoms, subscriptionRevertState };
}

async function planGrantReversal(
  tx: SQL,
  orgId: string,
  grants: readonly LockedGrantRow[],
  debits: readonly BonusClawbackEntry[],
  cashAtoms: bigint,
  due: bigint,
) {
  const byGrant = new Map<string, bigint>();
  for (const { grantId, atoms } of debits) {
    byGrant.set(grantId, (byGrant.get(grantId) ?? 0n) + atoms);
  }
  const available = grants.map((grant) => {
    const unswept = grant.expired ? toBigInt(grant.remaining_atoms, "remaining_atoms") : 0n;
    return { ...grant, remaining_atoms: String(unswept + (byGrant.get(grant.id) ?? 0n)) };
  });
  const retained = await planGrantRecovery(tx, orgId, available, due);
  for (const { grantId, atoms } of retained.clawbacks) {
    byGrant.set(grantId, byGrant.get(grantId)! - atoms);
  }
  return {
    grants: Array.from(byGrant, ([grantId, atoms]) => ({ grantId, atoms })).filter(
      ({ atoms }) => atoms > 0n,
    ),
    cashAtoms: cashAtoms - retained.cashAtoms,
    retainedAtoms: retained.grantAtoms + retained.cashAtoms,
  };
}

async function planReferralReversals(
  tx: SQL,
  locked: Map<string, LockedWallet>,
  pending: PendingRefundCompensation,
  transactionKey: string,
  refundedAtoms: bigint,
  orderCreditAtoms: bigint,
): Promise<ReferralClawbackEntry[]> {
  const rewards = await tx<
    (ReferralRewardRow &
      LockedGrantRow & {
        grant_debit: string;
        cash_debit: string;
      })[]
  >`
    SELECT r.id, r.referrer_org_id, r.wallet_grant_id, r.reward_atoms::text, r.clawed_back_atoms::text,
      g.remaining_atoms::text, (g.expired_at IS NOT NULL OR (g.expires_at IS NOT NULL AND g.expires_at <= now())) AS expired,
      coalesce(-t.grant_delta_atoms, 0)::text AS grant_debit, coalesce(-t.cash_delta_atoms, 0)::text AS cash_debit
    FROM public.referral_rewards r
    JOIN public.wallet_grants g ON g.id = r.wallet_grant_id
    LEFT JOIN public.wallet_transactions t ON t.idempotency_key = ${transactionKey} || ':ref:' || r.id::text
      AND t.kind = 'REFERRAL_CLAWBACK' AND t.reference_id = r.id::text
    WHERE r.trigger_id = ${pending.order.id} AND r.trigger_type IN ('FIRST_TOPUP', 'TOPUP')
    ORDER BY r.referrer_org_id, r.id FOR UPDATE OF r, g`;
  const missing = rewards.map((r) => r.referrer_org_id).filter((id) => !locked.has(id));
  if (missing.length) throw new RelockRetryError(missing);
  const referralClawbacks: ReferralClawbackEntry[] = [];
  for (const reward of rewards) {
    const reserved = pending.referralClawbacks.find((entry) => entry.rewardId === reward.id);
    const grantId = reward.wallet_grant_id;
    const atoms = (reserved?.grantAtoms ?? 0n) + toBigInt(reward.grant_debit, "grant_debit");
    const cash = (reserved?.cashAtoms ?? 0n) + toBigInt(reward.cash_debit, "cash_debit");
    if (atoms + cash === 0n) continue;
    const prior = toBigInt(reward.clawed_back_atoms, "clawed_back_atoms") - atoms - cash;
    const reversal = await planGrantReversal(
      tx,
      reward.referrer_org_id,
      [{ ...reward, id: grantId }],
      [{ grantId, atoms }],
      cash,
      remainingClawback(
        toBigInt(reward.reward_atoms, "reward_atoms"),
        prior,
        refundedAtoms,
        orderCreditAtoms,
      ),
    );
    referralClawbacks.push({
      rewardId: reward.id,
      referrerOrgId: reward.referrer_org_id,
      grantId,
      grantAtoms: reversal.grants[0]?.atoms ?? 0n,
      cashAtoms: reversal.cashAtoms,
    });
  }
  return referralClawbacks;
}

async function repriceChargebackInTx(
  tx: SQL,
  locked: Map<string, LockedWallet>,
  pending: PendingRefundCompensation,
  order: Pick<OrderRow, "credit_atoms" | "bonus_atoms" | "refunded_credit_atoms">,
  nextFiatCents: number,
): Promise<PendingRefundCompensation> {
  const [chargeback] = await tx<
    {
      id: string;
      idempotency_key: string;
      credit_atoms: string;
      bonus_cash: string;
      prior_bonus: string;
      grant_breakdown: WalletTransactionGrantBreakdownItem[];
    }[]
  >`
    SELECT r.id, t.idempotency_key, r.credit_atoms::text, (-t.cash_delta_atoms - r.credit_atoms)::text AS bonus_cash, t.grant_breakdown,
      (SELECT coalesce(sum(bonus_clawback_atoms), 0)::text FROM public.payment_refunds
       WHERE payment_order_id = r.payment_order_id AND kind = 'REFUND' AND status = 'SUCCEEDED') AS prior_bonus
    FROM public.payment_refunds r
    JOIN public.wallet_transactions t ON t.idempotency_key = 'payment_refund:' || r.provider || ':' || r.external_refund_id
      AND t.reference_type = 'payment_refund' AND t.reference_id = r.id::text AND t.kind = 'CHARGEBACK'
    WHERE r.payment_order_id = ${pending.order.id}::uuid AND r.kind = 'CHARGEBACK' AND r.status = 'SUCCEEDED'
    FOR UPDATE OF r`;
  if (!chargeback) failPayment("INVALID_STATE", "Chargeback ledger entry missing", 409);
  const total = toBigInt(order.credit_atoms, "credit_atoms");
  const next = refundedPrincipal(total, nextFiatCents, pending.order.fiat_amount_cents);
  const creditAtoms = toBigInt(order.refunded_credit_atoms, "refunded_credit_atoms") - next;
  const chargebackCredit =
    toBigInt(chargeback.credit_atoms, "credit_atoms") + pending.creditAtoms - creditAtoms;
  const bonus = await planGrantReversal(
    tx,
    pending.order.organization_id,
    await lockBonusGrants(tx, pending.order),
    [
      ...pending.bonusClawbacks,
      ...chargeback.grant_breakdown.map((item) => ({
        grantId: item.grant_id,
        atoms: -toBigInt(item.delta_atoms, "delta_atoms"),
      })),
    ],
    pending.bonusCashClawbackAtoms + toBigInt(chargeback.bonus_cash, "bonus_cash"),
    remainingClawback(
      toBigInt(order.bonus_atoms, "bonus_atoms"),
      toBigInt(chargeback.prior_bonus, "prior_bonus"),
      next,
      total,
    ),
  );
  const referralClawbacks = await planReferralReversals(
    tx,
    locked,
    pending,
    chargeback.idempotency_key,
    next,
    total,
  );
  await tx`
    UPDATE public.payment_refunds SET credit_atoms = ${String(chargebackCredit)}::bigint,
      bonus_clawback_atoms = ${String(bonus.retainedAtoms)}::bigint
    WHERE id = ${chargeback.id}::uuid`;
  return {
    ...pending,
    creditAtoms,
    bonusCashClawbackAtoms: bonus.cashAtoms,
    bonusClawbacks: bonus.grants,
    referralClawbacks,
  };
}

export async function compensateFailedRefund(
  db: SQL,
  quotaGuard: QuotaGuard | null,
  pending: PendingRefundCompensation,
): Promise<void> {
  const orgIds = [
    pending.order.organization_id,
    ...pending.referralClawbacks.map((entry) => entry.referrerOrgId),
  ];
  await withLockedWallets(db, quotaGuard, orgIds, async (tx, locked) => {
    let compensation = pending;
    const [currentRefund]: { status: PaymentRefundStatus }[] =
      await tx`SELECT status FROM public.payment_refunds WHERE id = ${compensation.refundId}::uuid FOR UPDATE`;
    if (!currentRefund || currentRefund.status !== "PENDING") {
      return { value: undefined, touchedOrgIds: [] as string[] };
    }
    const [currentOrder]: {
      status: PaymentOrderStatus;
      credit_atoms: string;
      bonus_atoms: string;
      refunded_fiat_cents: number;
      refunded_credit_atoms: string;
    }[] =
      await tx`SELECT status, credit_atoms::text, bonus_atoms::text, refunded_fiat_cents, refunded_credit_atoms::text FROM public.payment_orders WHERE id = ${compensation.order.id}::uuid FOR UPDATE`;
    if (currentOrder) {
      const nextRefundedFiat = Math.max(
        0,
        currentOrder.refunded_fiat_cents - compensation.fiatCents,
      );
      if (currentOrder.status === "CHARGEBACK" && pending.order.kind === "TOPUP") {
        compensation = await repriceChargebackInTx(
          tx,
          locked,
          pending,
          currentOrder,
          nextRefundedFiat,
        );
      }
      const currentRefundedCredit = toBigInt(
        currentOrder.refunded_credit_atoms,
        "refunded_credit_atoms",
      );
      const nextRefundedCredit =
        currentRefundedCredit > compensation.creditAtoms
          ? currentRefundedCredit - compensation.creditAtoms
          : 0n;
      const nextStatus: PaymentOrderStatus =
        currentOrder.status === "CHARGEBACK"
          ? "CHARGEBACK"
          : nextRefundedFiat === 0
            ? "PAID"
            : "PARTIALLY_REFUNDED";
      await tx`UPDATE public.payment_orders SET refunded_fiat_cents = ${nextRefundedFiat}, refunded_credit_atoms = ${`${nextRefundedCredit}`}::bigint, status = ${nextStatus} WHERE id = ${compensation.order.id}::uuid`;
    }

    await tx`UPDATE public.payment_refunds SET status = 'FAILED', dispatch_payload = NULL WHERE id = ${compensation.refundId}::uuid`;
    const refereeWallet = locked.get(compensation.order.organization_id)!;
    const transactionKey = `payment_refund:${compensation.order.provider}:${compensation.idempotencyKey}`;
    const touchedOrgIds = new Set([compensation.order.organization_id]);
    const revertReference: readonly [string, string] = [
      "payment_refund_revert",
      compensation.refundId,
    ];

    if (compensation.order.kind === "TOPUP") {
      let restoredBonusAtoms = 0n;
      const grantBreakdown: WalletTransactionGrantBreakdownItem[] = [];
      for (const entry of compensation.bonusClawbacks) {
        if (!(await isLiveGrantInTx(tx, entry.grantId))) continue;
        await adjustGrantRemainingInTx(tx, entry.grantId, entry.atoms);
        restoredBonusAtoms += entry.atoms;
        grantBreakdown.push({ grant_id: entry.grantId, delta_atoms: `${entry.atoms}` });
      }
      await applyWalletDeltaInTx(
        tx,
        refereeWallet,
        `${transactionKey}:revert`,
        compensation.kind,
        [0n, restoredBonusAtoms, compensation.creditAtoms + compensation.bonusCashClawbackAtoms],
        { grantBreakdown, reference: revertReference },
      );
      for (const entry of compensation.referralClawbacks) {
        const grantAtoms = (await isLiveGrantInTx(tx, entry.grantId)) ? entry.grantAtoms : 0n;
        if (grantAtoms + entry.cashAtoms <= 0n) continue;
        await adjustReferralClawbackInTx(
          tx,
          locked.get(entry.referrerOrgId)!,
          entry,
          `${transactionKey}:ref:${entry.rewardId}:revert`,
          grantAtoms,
          entry.cashAtoms,
        );
        touchedOrgIds.add(entry.referrerOrgId);
      }
    } else {
      let restoredSubscription = false;
      if (compensation.subscriptionRevertState) {
        const { subscriptionId, previousStatus, priorRemainingAtoms } =
          compensation.subscriptionRevertState;
        const [otherActiveSub]: { id: string }[] =
          previousStatus === "ACTIVE"
            ? await tx`SELECT id FROM public.subscriptions WHERE organization_id = ${compensation.order.organization_id}::uuid AND status = 'ACTIVE' AND id <> ${subscriptionId}::uuid FOR UPDATE`
            : [];
        if (!otherActiveSub) {
          await tx`UPDATE public.subscriptions SET status = ${previousStatus}, remaining_atoms = ${`${priorRemainingAtoms}`}::bigint, updated_at = now() WHERE id = ${subscriptionId}::uuid`;
          if (priorRemainingAtoms > 0n) {
            restoredSubscription = true;
            await applyWalletDeltaInTx(
              tx,
              refereeWallet,
              `${transactionKey}:sub_revert`,
              "SUBSCRIPTION_RESET",
              [priorRemainingAtoms, 0n, 0n],
              {
                subscriptionId,
                reference: revertReference,
                skipWalletUpdate: compensation.creditAtoms > 0n,
              },
            );
          }
        }
      }
      if (compensation.creditAtoms > 0n) {
        await applyWalletDeltaInTx(
          tx,
          refereeWallet,
          `${transactionKey}:revert`,
          compensation.kind,
          [0n, 0n, compensation.creditAtoms],
          { reference: revertReference },
        );
      } else if (!restoredSubscription) {
        await bumpWalletVersionInTx(tx, refereeWallet);
      }
    }
    return { value: undefined, touchedOrgIds: [...touchedOrgIds] };
  });
}
