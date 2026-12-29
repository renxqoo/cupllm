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
import { withLockedWallets } from "./db-locks.ts";
import { type OrderRow, computeProportionalCreditAtoms } from "./order-checkout.ts";
import { failPayment } from "./types.ts";

export type LockedSubscriptionRow = {
  id: string;
  status: SubscriptionStatus;
  allowance_atoms: string;
  remaining_atoms: string;
};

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
  const grants: LockedGrantRow[] =
    await tx`SELECT id, remaining_atoms::text, (expired_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= now())) AS expired FROM public.wallet_grants WHERE organization_id = ${order.organization_id}::uuid AND source = 'TOPUP_BONUS' AND reference_id = ${order.id} ORDER BY id ASC FOR UPDATE`;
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
  const creditAtoms = computeProportionalCreditAtoms(order, params.fiatCents);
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
  const [linkedSub]: {
    id: string;
    subscription_id: string;
    sub_delta_atoms: string;
    created_at: string;
  }[] = await tx`
    SELECT
      id::text,
      subscription_id::text,
      sub_delta_atoms::text,
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    FROM public.wallet_transactions
    WHERE organization_id = ${order.organization_id}::uuid
      AND reference_type = 'payment_order'
      AND reference_id = ${order.id}
      AND subscription_id IS NOT NULL
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `;
  let subscription: LockedSubscriptionRow | undefined;
  if (linkedSub?.subscription_id) {
    [subscription] = await tx<LockedSubscriptionRow[]>`
      SELECT id, status, allowance_atoms::text, remaining_atoms::text
      FROM public.subscriptions
      WHERE id = ${linkedSub.subscription_id}::uuid
      FOR UPDATE
    `;
  } else if (order.plan_id) {
    [subscription] = await tx<LockedSubscriptionRow[]>`
      SELECT id, status, allowance_atoms::text, remaining_atoms::text
      FROM public.subscriptions
      WHERE organization_id = ${order.organization_id}::uuid
        AND plan_id = ${order.plan_id}::uuid
      ORDER BY (status = 'ACTIVE') DESC, (status = 'PAST_DUE') DESC, updated_at DESC
      LIMIT 1
      FOR UPDATE
    `;
  }
  const [nextReset]: { next_at: string | null }[] =
    subscription && linkedSub
      ? await tx`
          SELECT to_char(min(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS next_at
          FROM public.wallet_transactions
          WHERE organization_id = ${order.organization_id}::uuid
            AND subscription_id = ${subscription.id}::uuid
            AND kind = 'SUBSCRIPTION_RESET'
            AND (
              created_at > ${linkedSub.created_at}::timestamptz
              OR (created_at = ${linkedSub.created_at}::timestamptz AND id > ${linkedSub.id}::uuid)
            )
        `
      : [{ next_at: null }];
  const isCurrentLivePeriod =
    subscription !== undefined &&
    (subscription.status === "ACTIVE" || subscription.status === "PAST_DUE") &&
    !nextReset?.next_at;
  let priorRemainingAtoms = 0n;
  let consumedAtoms = 0n;
  if (subscription) {
    const linkedAllowanceAtoms = linkedSub
      ? toBigInt(linkedSub.sub_delta_atoms, "sub_delta_atoms")
      : 0n;
    const allowanceAtoms =
      linkedAllowanceAtoms > 0n
        ? linkedAllowanceAtoms
        : toBigInt(subscription.allowance_atoms, "allowance_atoms");
    if (isCurrentLivePeriod) {
      priorRemainingAtoms = toBigInt(subscription.remaining_atoms, "remaining_atoms");
      consumedAtoms = allowanceAtoms - priorRemainingAtoms;
    } else {
      const periodStartIso = linkedSub?.created_at ?? order.paid_at ?? null;
      const periodStartId = linkedSub?.id ?? null;
      const periodEndIso = nextReset?.next_at ?? null;
      const [expired]: { atoms: string }[] = await tx`
        SELECT coalesce(-sum(sub_delta_atoms), 0)::text AS atoms
        FROM public.wallet_transactions
        WHERE organization_id = ${order.organization_id}::uuid
          AND subscription_id = ${subscription.id}::uuid
          AND kind = 'SUBSCRIPTION_EXPIRE'
          AND (
            ${periodStartIso}::timestamptz IS NULL
            OR created_at > ${periodStartIso}::timestamptz
            OR (
              created_at = ${periodStartIso}::timestamptz
              AND (${periodStartId}::uuid IS NULL OR id > ${periodStartId}::uuid)
            )
          )
          AND (${periodEndIso}::timestamptz IS NULL OR created_at <= ${periodEndIso}::timestamptz)
      `;
      const rawExpired = toBigInt(expired?.atoms ?? "0", "expired_subscription_atoms");
      const expiredUnusedAtoms =
        rawExpired <= 0n ? 0n : rawExpired > allowanceAtoms ? allowanceAtoms : rawExpired;
      consumedAtoms = allowanceAtoms - expiredUnusedAtoms;
    }
  }
  if (params.requireFunds && refereeWallet.cashAtoms < consumedAtoms) {
    failPayment("INSUFFICIENT_CASH_FOR_REFUND", "Insufficient cash balance", 409);
  }
  let subscriptionRevertState: SubscriptionRevertState | undefined;
  if (subscription && isCurrentLivePeriod) {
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

export async function compensateFailedRefund(
  db: SQL,
  quotaGuard: QuotaGuard | null,
  compensation: PendingRefundCompensation,
): Promise<void> {
  const orgIds = [
    compensation.order.organization_id,
    ...compensation.referralClawbacks.map((entry) => entry.referrerOrgId),
  ];
  await withLockedWallets(db, quotaGuard, orgIds, async (tx, locked) => {
    const [currentRefund]: { status: PaymentRefundStatus }[] =
      await tx`SELECT status FROM public.payment_refunds WHERE id = ${compensation.refundId}::uuid FOR UPDATE`;
    if (!currentRefund || currentRefund.status !== "PENDING") {
      return { value: undefined, touchedOrgIds: [] as string[] };
    }
    await tx`UPDATE public.payment_refunds SET status = 'FAILED', dispatch_payload = NULL WHERE id = ${compensation.refundId}::uuid`;
    const [currentOrder]: {
      status: PaymentOrderStatus;
      refunded_fiat_cents: number;
      refunded_credit_atoms: string;
    }[] =
      await tx`SELECT status, refunded_fiat_cents, refunded_credit_atoms::text FROM public.payment_orders WHERE id = ${compensation.order.id}::uuid FOR UPDATE`;
    if (currentOrder) {
      const nextRefundedFiat = Math.max(
        0,
        currentOrder.refunded_fiat_cents - compensation.fiatCents,
      );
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
