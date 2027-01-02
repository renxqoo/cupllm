import { type QuotaGuard, toBigInt } from "@gateway/billing";
import type { PaymentRefundView } from "@gateway/contracts";
import {
  type FiatCurrency,
  type PaymentOrderStatus,
  type PaymentProvider,
  type PaymentRefundKind,
  fastUuidV7,
} from "@gateway/db";
import type { SQL } from "bun";
import { RelockRetryError, UUID_PATTERN, withLockedWallets } from "./db-locks.ts";
import { ORDER_SELECT_ISO, type OrderRow } from "./order-checkout.ts";
import {
  type BonusClawbackEntry,
  type PendingRefundCompensation,
  type ReferralClawbackEntry,
  type ReferralRewardRow,
  type SubscriptionRevertState,
  applySubscriptionRefundInTx,
  applyTopupRefundInTx,
  compensateFailedRefund,
  voidIssuedInvoiceInTx,
} from "./order-refund-tx.ts";
import {
  PaymentError,
  type PaymentAdapter,
  type RefundCheckoutResult,
  type VerifiedWebhookEvent,
  failPayment,
} from "./types.ts";

type PaymentRefundRow = Omit<PaymentRefundView, "provider" | "created_at"> & {
  request_key: string | null;
};
type ResolvedRefundStatus = "PENDING" | "SUCCEEDED";

type OrderProbeRow = {
  id: string;
  organization_id: string;
  referrer_org_ids: string[] | null;
};

type ExecuteOrderRefundOptions = {
  orderId?: string | undefined;
  externalOrderId?: string | undefined;
  fallbackExternalOrderIds?: readonly string[] | undefined;
  externalRefundId?: string | undefined;
  provider?: PaymentProvider | undefined;
  fiatCents: number;
  cumulativeRefundFiatCents?: number | undefined;
  fiatCurrency?: FiatCurrency | undefined;
  kind: PaymentRefundKind;
  idempotencyKey: string;
  refundRequestId?: string | undefined;
  reserveForPsp: boolean;
  reason?: string;
  fromWebhook: boolean;
  adapter?: PaymentAdapter | undefined;
};

const DEFINITIVE_PRE_EXECUTION_CODES = new Set([
  "UNSUPPORTED_FIAT_CURRENCY",
  "INVALID_ARGUMENT",
  "INVALID_AMOUNT",
  "INVALID_URL",
  "UNSAFE_UPSTREAM_URL",
  "MISSING_PAYMENT_INTENT",
]);

const AMBIGUOUS_CLIENT_CODES = new Set(["INVALID_WEBHOOK_PAYLOAD"]);

export function isDefinitivePreExecutionRejection(error: unknown): boolean {
  if (!(error instanceof PaymentError)) return false;
  if (DEFINITIVE_PRE_EXECUTION_CODES.has(error.code)) return true;
  if (AMBIGUOUS_CLIENT_CODES.has(error.code)) return false;
  return (
    error.statusCode >= 400 &&
    error.statusCode < 500 &&
    error.statusCode !== 408 &&
    error.statusCode !== 409 &&
    error.statusCode !== 413
  );
}

const REFUND_SELECT_COLUMNS = `id, payment_order_id, external_refund_id, request_key, kind, fiat_cents, credit_atoms::text, bonus_clawback_atoms::text, status`;

type SerializedBonusClawbackEntry = {
  grantId: string;
  atoms: string;
};

type SerializedReferralClawbackEntry = {
  rewardId: string;
  referrerOrgId: string;
  grantId: string;
  grantAtoms: string;
  cashAtoms: string;
};

type SerializedSubscriptionRevertState = {
  subscriptionId: string;
  previousStatus: SubscriptionRevertState["previousStatus"];
  priorRemainingAtoms: string;
};

type SerializedPendingRefundCompensation = Omit<
  PendingRefundCompensation,
  | "creditAtoms"
  | "bonusCashClawbackAtoms"
  | "bonusClawbacks"
  | "referralClawbacks"
  | "subscriptionRevertState"
> & {
  creditAtoms: string;
  bonusCashClawbackAtoms: string;
  bonusClawbacks: readonly SerializedBonusClawbackEntry[];
  referralClawbacks: readonly SerializedReferralClawbackEntry[];
  subscriptionRevertState?: SerializedSubscriptionRevertState | undefined;
};

export function serializeRefundCompensation(compensation: PendingRefundCompensation): string {
  const encoded: SerializedPendingRefundCompensation = {
    refundId: compensation.refundId,
    reason: compensation.reason,
    order: compensation.order,
    fiatCents: compensation.fiatCents,
    kind: compensation.kind,
    idempotencyKey: compensation.idempotencyKey,
    creditAtoms: compensation.creditAtoms.toString(),
    bonusCashClawbackAtoms: compensation.bonusCashClawbackAtoms.toString(),
    bonusClawbacks: compensation.bonusClawbacks.map((entry) => ({
      grantId: entry.grantId,
      atoms: entry.atoms.toString(),
    })),
    referralClawbacks: compensation.referralClawbacks.map((entry) => ({
      rewardId: entry.rewardId,
      referrerOrgId: entry.referrerOrgId,
      grantId: entry.grantId,
      grantAtoms: entry.grantAtoms.toString(),
      cashAtoms: entry.cashAtoms.toString(),
    })),
    ...(compensation.subscriptionRevertState
      ? {
          subscriptionRevertState: {
            subscriptionId: compensation.subscriptionRevertState.subscriptionId,
            previousStatus: compensation.subscriptionRevertState.previousStatus,
            priorRemainingAtoms:
              compensation.subscriptionRevertState.priorRemainingAtoms.toString(),
          },
        }
      : {}),
  };
  return JSON.stringify(encoded);
}

export function deserializeRefundCompensation(rawPayload: string): PendingRefundCompensation {
  const parsed = JSON.parse(rawPayload) as SerializedPendingRefundCompensation;
  return {
    refundId: parsed.refundId,
    reason: parsed.reason,
    order: parsed.order,
    fiatCents: parsed.fiatCents,
    kind: parsed.kind,
    idempotencyKey: parsed.idempotencyKey,
    creditAtoms: toBigInt(parsed.creditAtoms, "creditAtoms"),
    bonusCashClawbackAtoms: toBigInt(parsed.bonusCashClawbackAtoms, "bonusCashClawbackAtoms"),
    bonusClawbacks: (parsed.bonusClawbacks ?? []).map((entry) => ({
      grantId: entry.grantId,
      atoms: toBigInt(entry.atoms, "atoms"),
    })),
    referralClawbacks: (parsed.referralClawbacks ?? []).map((entry) => ({
      rewardId: entry.rewardId,
      referrerOrgId: entry.referrerOrgId,
      grantId: entry.grantId,
      grantAtoms: toBigInt(entry.grantAtoms, "grantAtoms"),
      cashAtoms: toBigInt(entry.cashAtoms, "cashAtoms"),
    })),
    ...(parsed.subscriptionRevertState
      ? {
          subscriptionRevertState: {
            subscriptionId: parsed.subscriptionRevertState.subscriptionId,
            previousStatus: parsed.subscriptionRevertState.previousStatus,
            priorRemainingAtoms: toBigInt(
              parsed.subscriptionRevertState.priorRemainingAtoms,
              "priorRemainingAtoms",
            ),
          },
        }
      : {}),
  };
}

async function probeOrderForRefund(
  db: SQL,
  options: Pick<
    ExecuteOrderRefundOptions,
    "orderId" | "externalOrderId" | "fallbackExternalOrderIds" | "provider"
  >,
): Promise<OrderProbeRow> {
  const orderId =
    options.orderId && UUID_PATTERN.test(options.orderId) ? options.orderId.toLowerCase() : null;
  const externalIds = [
    ...(options.externalOrderId ? [options.externalOrderId] : []),
    ...(options.fallbackExternalOrderIds ?? []),
  ];
  const [probe, conflict] = await db<OrderProbeRow[]>`
    SELECT o.id, o.organization_id,
      array_agg(DISTINCT r.referrer_org_id) FILTER (WHERE r.referrer_org_id IS NOT NULL) AS referrer_org_ids
    FROM public.payment_orders o LEFT JOIN public.referral_rewards r
      ON r.trigger_id = o.id::text AND r.trigger_type IN ('FIRST_TOPUP', 'TOPUP')
    WHERE o.id = ${orderId}::uuid
      OR (o.provider = ${options.provider ?? null} AND o.external_id = ANY(${db.array(externalIds, "TEXT")}))
    GROUP BY o.id`;
  if (!probe) failPayment("ORDER_NOT_FOUND", "Payment order not found", 404);
  if (conflict || (orderId && orderId !== probe.id))
    failPayment("ORDER_MISMATCH", "Refund references conflicting payment orders", 409);
  return probe;
}

async function executeOrderRefund(
  db: SQL,
  quotaGuard: QuotaGuard | null,
  options: ExecuteOrderRefundOptions,
) {
  if (!Number.isSafeInteger(options.fiatCents) || options.fiatCents <= 0) {
    failPayment("INVALID_AMOUNT", "Invalid fiatCents");
  }
  const probe = await probeOrderForRefund(db, options);
  const initialOrgIds = [probe.organization_id, ...(probe.referrer_org_ids ?? [])];
  const { value } = await withLockedWallets(db, quotaGuard, initialOrgIds, async (tx, locked) => {
    const queryRows = <T>(sqlText: string, params: unknown[]) => tx.unsafe<T[]>(sqlText, params);
    const [order] = await queryRows<OrderRow>(
      `SELECT ${ORDER_SELECT_ISO} FROM public.payment_orders WHERE id = $1::uuid FOR UPDATE`,
      [probe.id],
    );
    if (!order) failPayment("ORDER_NOT_FOUND", "Payment order not found", 404);
    if (options.provider && order.provider !== options.provider) {
      failPayment("PROVIDER_MISMATCH", "Provider mismatch", 409);
    }
    const stored = order.external_id;
    if (options.fromWebhook && stored) {
      const references = [options.externalOrderId, ...(options.fallbackExternalOrderIds ?? [])];
      const prefix = order.provider === "stripe" ? /^(?:pi|ch|in|cs)_/.exec(stored)?.[0] : "";
      if (
        prefix !== undefined &&
        references.some((id) => id && id.startsWith(prefix) && id !== stored)
      )
        failPayment("ORDER_MISMATCH", "Refund does not match the original payment", 409);
    }
    if (options.fiatCurrency && order.fiat_currency !== options.fiatCurrency) {
      failPayment("CURRENCY_MISMATCH", "Currency mismatch", 409);
    }

    const buildNoopOutcome = (
      applied: boolean,
      refundRow?: PaymentRefundRow,
      invoiceVoided = false,
      externalRefundIdOverride?: string,
    ) => ({
      value: {
        applied,
        refundId: refundRow?.id ?? "",
        externalRefundId:
          externalRefundIdOverride ?? refundRow?.external_refund_id ?? options.idempotencyKey,
        orderId: order.id,
        orderStatus: order.status,
        refundStatus: (!applied && refundRow?.status === "PENDING"
          ? "PENDING"
          : "SUCCEEDED") as ResolvedRefundStatus,
        creditAtoms: refundRow ? toBigInt(refundRow.credit_atoms, "credit_atoms") : 0n,
        bonusClawbackAtoms: refundRow
          ? toBigInt(refundRow.bonus_clawback_atoms, "bonus_clawback_atoms")
          : 0n,
        referralClawbackAtoms: 0n,
        invoiceVoided,
      },
      touchedOrgIds: [] as string[],
    });

    const transactionKey = `payment_refund:${order.provider}:${options.idempotencyKey}`;
    const refundSelectSql = `SELECT ${REFUND_SELECT_COLUMNS} FROM public.payment_refunds`;
    const externalId = options.externalRefundId ?? options.idempotencyKey;
    const requestKey = options.fromWebhook ? options.refundRequestId : options.idempotencyKey;
    const matches = await queryRows<PaymentRefundRow>(
      `${refundSelectSql} WHERE provider = $1 AND (external_refund_id = $2 OR request_key = $3) ORDER BY id FOR UPDATE`,
      [order.provider, externalId, requestKey ?? null],
    );
    const existingRefund = matches[0];
    if (order.provider === "alipay") {
      const cumulative = options.cumulativeRefundFiatCents;
      if (cumulative !== undefined) {
        if (
          !Number.isSafeInteger(cumulative) ||
          cumulative <= 0 ||
          cumulative > order.fiat_amount_cents
        ) {
          failPayment("REFUND_EXCEEDS_ORDER", "Invalid cumulative refund amount", 409);
        }
        await tx`INSERT INTO public.payment_refund_receipts
          (provider, external_refund_id, payment_order_id, cumulative_fiat_cents)
          VALUES (${order.provider}, ${externalId}, ${order.id}::uuid, ${cumulative})
          ON CONFLICT DO NOTHING`;
      }
      const [receipt] = await tx<{ payment_order_id: string; cumulative_fiat_cents: number }[]>`
        SELECT payment_order_id, cumulative_fiat_cents FROM public.payment_refund_receipts
        WHERE provider = ${order.provider} AND external_refund_id = ${externalId}`;
      if (
        receipt &&
        (receipt.payment_order_id !== order.id ||
          (cumulative !== undefined
            ? receipt.cumulative_fiat_cents !== cumulative
            : !existingRefund))
      ) {
        failPayment(
          "IDEMPOTENCY_KEY_CONFLICT",
          "Refund identity already included in a cumulative payment",
          409,
        );
      }
    }
    if (existingRefund) {
      const awaitingProviderId =
        existingRefund.status === "PENDING" &&
        existingRefund.external_refund_id === existingRefund.request_key;
      const cumulativeMatchesExisting =
        options.fromWebhook &&
        options.cumulativeRefundFiatCents !== undefined &&
        options.cumulativeRefundFiatCents >= existingRefund.fiat_cents &&
        options.cumulativeRefundFiatCents <= order.fiat_amount_cents &&
        (existingRefund.status === "SUCCEEDED"
          ? options.cumulativeRefundFiatCents <= order.refunded_fiat_cents
          : options.cumulativeRefundFiatCents === order.refunded_fiat_cents);
      if (
        matches.length !== 1 ||
        existingRefund.payment_order_id !== order.id ||
        (existingRefund.fiat_cents !== options.fiatCents && !cumulativeMatchesExisting) ||
        existingRefund.kind !== options.kind ||
        ((options.externalRefundId || options.fromWebhook) &&
          existingRefund.external_refund_id !== externalId &&
          !(options.fromWebhook && awaitingProviderId))
      ) {
        failPayment(
          "IDEMPOTENCY_KEY_CONFLICT",
          "Refund identity, amount or kind does not match",
          409,
        );
      }
      if (existingRefund.status === "FAILED")
        failPayment("REFUND_ALREADY_FAILED", "Refund already failed", 409);
      if (!existingRefund.request_key && requestKey) {
        await tx`UPDATE public.payment_refunds SET request_key = ${requestKey} WHERE id = ${existingRefund.id}::uuid`;
      }
      if (options.fromWebhook && existingRefund.status === "PENDING") {
        await tx`UPDATE public.payment_refunds SET status = 'SUCCEEDED', dispatch_payload = NULL, external_refund_id = ${externalId} WHERE id = ${existingRefund.id}::uuid`;
        return buildNoopOutcome(
          true,
          existingRefund,
          await voidIssuedInvoiceInTx(tx, order.id, order.status),
          externalId,
        );
      }
      return buildNoopOutcome(false, existingRefund);
    }

    const pendingRefunds = await queryRows<PaymentRefundRow>(
      `${refundSelectSql} WHERE payment_order_id = $1::uuid AND status = 'PENDING' FOR UPDATE`,
      [order.id],
    );
    if (pendingRefunds.length > 0 && !(options.fromWebhook && options.kind === "CHARGEBACK")) {
      failPayment("REFUND_IN_PROGRESS", "Another refund is already in progress", 409);
    }

    let effectiveFiatCents = options.fiatCents;
    if (options.fromWebhook && options.cumulativeRefundFiatCents !== undefined) {
      if (options.cumulativeRefundFiatCents > order.fiat_amount_cents) {
        failPayment("REFUND_EXCEEDS_ORDER", "Refund exceeds order", 409);
      }
      effectiveFiatCents = options.cumulativeRefundFiatCents - order.refunded_fiat_cents;
      if (effectiveFiatCents <= 0) {
        return buildNoopOutcome(false);
      }
    }

    if (
      !options.fromWebhook &&
      options.kind === "CHARGEBACK" &&
      !options.externalRefundId?.trim()
    ) {
      failPayment(
        "EXTERNAL_REFUND_ID_REQUIRED",
        "external_refund_id is required when recording a chargeback",
        400,
      );
    }
    if (order.status !== "PAID" && order.status !== "PARTIALLY_REFUNDED") {
      failPayment("ORDER_NOT_REFUNDABLE", "Order not refundable", 409);
    }
    if (
      options.reserveForPsp &&
      (!options.adapter || options.adapter.provider !== order.provider)
    ) {
      failPayment("ADAPTER_REQUIRED", "Matching adapter required");
    }
    if (options.reserveForPsp && !order.external_id) {
      failPayment("MISSING_EXTERNAL_ID", "Order missing external_id", 409);
    }
    if (order.refunded_fiat_cents + effectiveFiatCents > order.fiat_amount_cents) {
      failPayment("REFUND_EXCEEDS_ORDER", "Refund exceeds order", 409);
    }

    const referralRewards: ReferralRewardRow[] =
      order.kind === "TOPUP"
        ? await tx`SELECT id, referrer_org_id, reward_atoms::text, clawed_back_atoms::text, wallet_grant_id FROM public.referral_rewards WHERE trigger_id = ${order.id} AND trigger_type IN ('FIRST_TOPUP', 'TOPUP') ORDER BY referrer_org_id ASC, id ASC FOR UPDATE`
        : [];
    const missingReferrerIds = referralRewards
      .map((reward) => reward.referrer_org_id)
      .filter((orgId) => !locked.has(orgId));
    if (missingReferrerIds.length > 0) throw new RelockRetryError(missingReferrerIds);

    const refereeWallet = locked.get(order.organization_id)!;
    const refundId = fastUuidV7();
    const touchedOrgIds = new Set([order.organization_id]);
    const previousRefundedCreditAtoms = toBigInt(
      order.refunded_credit_atoms,
      "refunded_credit_atoms",
    );
    const refundReference: readonly [string, string] = ["payment_refund", refundId];
    const requireFunds = options.kind === "REFUND" && !options.fromWebhook;
    let creditAtoms = 0n;
    let bonusClawbackAtoms = 0n;
    let bonusCashClawbackAtoms = 0n;
    let nextRefundedCreditAtoms = previousRefundedCreditAtoms;
    let bonusClawbacks: BonusClawbackEntry[] = [];
    let referralClawbacks: ReferralClawbackEntry[] = [];
    let subscriptionRevertState: SubscriptionRevertState | undefined;

    if (order.kind === "TOPUP") {
      const topupResult = await applyTopupRefundInTx(tx, {
        order,
        fiatCents: effectiveFiatCents,
        kind: options.kind,
        requireFunds,
        transactionKey,
        refundReference,
        previousRefundedCreditAtoms,
        refereeWallet,
        lockedWallets: locked,
        referralRewards,
      });
      creditAtoms = topupResult.creditAtoms;
      bonusClawbackAtoms = topupResult.bonusClawbackAtoms;
      bonusCashClawbackAtoms = topupResult.bonusCashClawbackAtoms;
      nextRefundedCreditAtoms = topupResult.nextRefundedCreditAtoms;
      bonusClawbacks = topupResult.bonusClawbacks;
      referralClawbacks = topupResult.referralClawbacks;
      for (const entry of referralClawbacks) touchedOrgIds.add(entry.referrerOrgId);
    } else {
      const subResult = await applySubscriptionRefundInTx(tx, {
        order,
        fiatCents: effectiveFiatCents,
        kind: options.kind,
        requireFunds,
        transactionKey,
        refundReference,
        refereeWallet,
      });
      creditAtoms = subResult.creditAtoms;
      subscriptionRevertState = subResult.subscriptionRevertState;
    }

    const nextRefundedFiatCents = order.refunded_fiat_cents + effectiveFiatCents;
    const isFullyRefunded =
      nextRefundedFiatCents === order.fiat_amount_cents &&
      (order.kind === "SUBSCRIPTION" ||
        nextRefundedCreditAtoms === toBigInt(order.credit_atoms, "credit_atoms"));
    const nextOrderStatus: PaymentOrderStatus =
      options.kind === "CHARGEBACK"
        ? "CHARGEBACK"
        : isFullyRefunded
          ? "REFUNDED"
          : "PARTIALLY_REFUNDED";
    await tx`UPDATE public.payment_orders SET refunded_fiat_cents = ${nextRefundedFiatCents}, refunded_credit_atoms = ${`${nextRefundedCreditAtoms}`}::bigint, status = ${nextOrderStatus} WHERE id = ${order.id}::uuid`;
    const refundStatus: ResolvedRefundStatus = options.reserveForPsp ? "PENDING" : "SUCCEEDED";
    const invoiceVoided = options.reserveForPsp
      ? false
      : await voidIssuedInvoiceInTx(tx, order.id, nextOrderStatus);
    const compensation: PendingRefundCompensation | undefined = options.reserveForPsp
      ? {
          refundId,
          reason: options.reason ?? "",
          order: {
            id: order.id,
            kind: order.kind,
            provider: order.provider,
            organization_id: order.organization_id,
            external_id: order.external_id,
            fiat_currency: order.fiat_currency,
            fiat_amount_cents: order.fiat_amount_cents,
          },
          fiatCents: effectiveFiatCents,
          kind: options.kind,
          idempotencyKey: options.idempotencyKey,
          creditAtoms,
          bonusCashClawbackAtoms,
          bonusClawbacks,
          referralClawbacks,
          subscriptionRevertState,
        }
      : undefined;
    const payload = compensation ? serializeRefundCompensation(compensation) : null;
    await tx`
      INSERT INTO public.payment_refunds (
        id, payment_order_id, provider, external_refund_id, kind, fiat_cents,
        credit_atoms, bonus_clawback_atoms, status, dispatch_payload, request_key
      ) VALUES (
        ${refundId}::uuid, ${order.id}::uuid, ${order.provider}, ${externalId},
        ${options.kind}, ${effectiveFiatCents}, ${String(creditAtoms)}::bigint,
        ${String(bonusClawbackAtoms)}::bigint, ${refundStatus}, ${payload}::text::jsonb, ${requestKey ?? null}
      )
    `;
    return {
      value: {
        applied: true,
        refundId,
        externalRefundId: externalId,
        orderId: order.id,
        orderStatus: nextOrderStatus,
        refundStatus,
        creditAtoms,
        bonusClawbackAtoms,
        referralClawbackAtoms: referralClawbacks.reduce(
          (sum, entry) => sum + entry.grantAtoms + entry.cashAtoms,
          0n,
        ),
        invoiceVoided,
      },
      touchedOrgIds: [...touchedOrgIds],
    };
  });
  return value;
}

export type InitiateOrderRefundParams = {
  paymentOrderId: string;
  reason: string;
  fiatCents: number;
  kind: PaymentRefundKind;
  provider?: PaymentProvider | undefined;
  idempotencyKey?: string | undefined;
  externalRefundId?: string | undefined;
  refundRequestId?: string | undefined;
  adapter?: PaymentAdapter | undefined;
};

async function claimRefundDispatch(
  db: SQL,
  refundId: string,
  provider: PaymentProvider,
  idempotencyKey: string,
): Promise<PendingRefundCompensation | undefined> {
  const [claimed] = await db<{ payload: string }[]>`
    UPDATE public.payment_refunds SET dispatch_started_at = now()
    WHERE id = ${refundId}::uuid AND provider = ${provider} AND status = 'PENDING'
      AND dispatch_started_at IS NULL AND dispatch_payload->>'idempotencyKey' = ${idempotencyKey}
    RETURNING dispatch_payload::text AS payload
  `;
  if (!claimed) return undefined;
  return deserializeRefundCompensation(claimed.payload);
}

export async function initiateOrderRefund(
  db: SQL,
  quotaGuard: QuotaGuard | null,
  input: InitiateOrderRefundParams,
) {
  const rawKey = input.idempotencyKey ?? input.refundRequestId ?? input.externalRefundId;
  const idempotencyKey = (rawKey ?? crypto.randomUUID()).trim();
  if (!idempotencyKey) failPayment("INVALID_ARGUMENT", "idempotencyKey must be non-empty");
  const requiresPspCall = input.kind === "REFUND" && !input.externalRefundId;
  const result = await executeOrderRefund(db, quotaGuard, {
    orderId: input.paymentOrderId,
    externalRefundId: input.externalRefundId,
    provider: input.provider,
    fiatCents: input.fiatCents,
    kind: input.kind,
    idempotencyKey,
    reserveForPsp: requiresPspCall,
    reason: input.reason,
    fromWebhook: false,
    adapter: input.adapter,
  });
  if (!requiresPspCall || result.refundStatus !== "PENDING" || !input.adapter) return result;
  const compensation = await claimRefundDispatch(
    db,
    result.refundId,
    input.adapter.provider,
    idempotencyKey,
  );
  if (!compensation) return result;

  let pspRefund: RefundCheckoutResult;
  try {
    pspRefund = await input.adapter.refund({
      orderId: compensation.order.id,
      externalOrderId: compensation.order.external_id!,
      refundRequestId: idempotencyKey,
      fiatCurrency: compensation.order.fiat_currency,
      fiatCents: compensation.fiatCents,
      totalFiatCents: compensation.order.fiat_amount_cents,
      reason: compensation.reason,
    });
  } catch (error) {
    if (isDefinitivePreExecutionRejection(error)) {
      await compensateFailedRefund(db, quotaGuard, compensation);
      throw error;
    }
    failPayment(
      "PSP_REFUND_OUTCOME_UNKNOWN",
      `Payment provider refund outcome unknown; refund ${result.refundId} left PENDING for reconciliation`,
      502,
      error,
    );
  }

  const nextStatus: ResolvedRefundStatus =
    pspRefund.status === "SUCCEEDED" ? "SUCCEEDED" : "PENDING";
  const postRefund = await db.begin("isolation level read committed", async (tx) => {
    const [updated] = await tx<{ status: ResolvedRefundStatus }[]>`
      UPDATE public.payment_refunds SET status = ${nextStatus},
        external_refund_id = COALESCE(${pspRefund.externalRefundId}, external_refund_id),
        dispatch_payload = CASE WHEN ${nextStatus} = 'PENDING' THEN dispatch_payload ELSE NULL END
      WHERE id = ${result.refundId}::uuid AND status = 'PENDING' RETURNING status
    `;
    const refundStatus = updated?.status ?? "SUCCEEDED";
    return {
      refundStatus,
      invoiceVoided:
        refundStatus === "SUCCEEDED"
          ? await voidIssuedInvoiceInTx(tx, result.orderId, result.orderStatus)
          : false,
    };
  });
  return {
    ...result,
    externalRefundId: pspRefund.externalRefundId || idempotencyKey,
    ...postRefund,
  };
}

export async function applyWebhookOrderRefund(
  db: SQL,
  quotaGuard: QuotaGuard | null,
  event: Extract<VerifiedWebhookEvent, { type: "order.refunded" | "order.chargeback" }>,
) {
  const kind: PaymentRefundKind = event.type === "order.chargeback" ? "CHARGEBACK" : "REFUND";
  const items =
    event.type === "order.refunded" && event.refundItems?.length
      ? event.refundItems
      : [
          {
            externalRefundId: event.externalRefundId,
            fiatCents: event.fiatCents,
            refundRequestId: event.refundRequestId,
          },
        ];
  const applyRefundItem = (item: {
    externalRefundId: string;
    fiatCents: number;
    refundRequestId?: string | undefined;
  }) =>
    executeOrderRefund(db, quotaGuard, {
      orderId: event.orderId,
      externalOrderId: event.externalOrderId,
      fallbackExternalOrderIds: event.fallbackExternalOrderIds,
      provider: event.provider,
      fiatCents: item.fiatCents,
      cumulativeRefundFiatCents: event.cumulativeRefundFiatCents,
      fiatCurrency: event.fiatCurrency,
      kind,
      idempotencyKey: item.externalRefundId,
      refundRequestId: item.refundRequestId,
      reserveForPsp: false,
      fromWebhook: true,
    });
  let lastResult = await applyRefundItem(items[0]!);
  let applied = lastResult.applied;
  let refundId = lastResult.refundId || undefined;
  for (const item of items.slice(1)) {
    lastResult = await applyRefundItem(item);
    if (lastResult.applied) {
      applied = true;
      refundId = lastResult.refundId || undefined;
    }
  }
  return { applied, orderId: lastResult.orderId, orderStatus: lastResult.orderStatus, refundId };
}
