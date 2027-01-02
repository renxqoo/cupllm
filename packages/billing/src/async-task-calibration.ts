import { fastUuidV7, type WalletTransactionGrantBreakdownItem, readJsonObject } from "@gateway/db";
import type { SettlementCurrency, cacheWriteBuckets } from "@gateway/kernel";
import type { SQL } from "bun";
import { drawFunds } from "./fund-draw.ts";
import { readOrgBalancesInTx } from "./hydration.ts";
import { correctChargeCostsInTx } from "./rollups.ts";
import * as B from "./types.ts";
import { syncChargeSnapshots } from "./wallet-tx-primitives.ts";
import { lockWalletsAsc, refundUsageChargeInTx, type LockedWallet } from "./wallet-mutations.ts";

export type CalibrateAsyncTaskChargeInput = {
  readonly taskId: string;
  readonly writes?: ReturnType<typeof cacheWriteBuckets>;
  readonly actualCustomerCostAtoms: bigint | null;
  readonly customerError?: string;
  readonly supplierError?: string;
  readonly actualSupplierCurrency?: string;
  readonly actualSupplierCostAtoms?: bigint | undefined;
  readonly actualSupplierCostUsdAtoms?: bigint | undefined;
  readonly reason?: string | undefined;
};

export type CalibrateAsyncTaskChargeResult = {
  readonly status:
    "SKIPPED" | "ALREADY_CALIBRATED" | "EXACT" | "REFUNDED" | "ALREADY_REFUNDED" | "SURCHARGED";
  readonly initialAtoms: bigint;
  readonly actualAtoms: bigint;
  readonly deltaAtoms: bigint;
  readonly transactionId: string | null;
  readonly adjustmentChargeId: string | null;
};

type TaskProbeRow = {
  organization_id: string;
  charge_id: string | null;
  charge_created_at: string | null;
};

type LockedTaskRow = {
  id: string;
  organization_id: string;
  charge_id: string | null;
  status: string;
  result_json: Record<string, unknown> | string | null;
};

type OriginalChargeRow = {
  id: string;
  organization_id: string;
  api_key_id: string | null;
  member_user_id: string | null;
  spend_window_key: string | null;
  model_id: string;
  channel_id: string | null;
  channel_key_id: string | null;
  operation: string;
  customer_currency: SettlementCurrency;
  customer_cost_atoms: string;
  refunded_atoms: string;
  subsidy_atoms: string;
  supplier_currency: string;
  supplier_cost_atoms: string;
  supplier_cost_usd_atoms: string;
  cache_write_5m_tokens: string;
  cache_write_1h_tokens: string;
  cache_write_12h_tokens: string;
  fx_rate_snapshot: string | null;
  created_at_iso: string;
};

type BucketRow = { id: string; remaining_atoms: string };

type KeySpendRow = {
  api_key_id: string;
  window_key: string;
  currency: SettlementCurrency;
  spent_atoms: string;
  spend_version: string;
};

type MemberAllocRow = {
  organization_id: string;
  user_id: string;
  currency: SettlementCurrency;
  allocated_atoms: string;
  spent_atoms: string;
  allocation_version: string;
  expires_at_ms: string;
};

type Movement = {
  readonly transactionId: string | null;
  readonly adjustmentChargeId: string | null;
  readonly keySnap: B.HydratedKeySpend | null;
  readonly memberSnap: B.HydratedMemberAllocation | null;
};

const NO_MOVEMENT: Movement = {
  transactionId: null,
  adjustmentChargeId: null,
  keySnap: null,
  memberSnap: null,
};

function settleFinalPrice(charge: {
  readonly costAtoms: bigint;
  readonly subsidyAtoms: bigint;
  readonly refundedAtoms: bigint;
  readonly priceAtoms: bigint;
}) {
  const { costAtoms, subsidyAtoms, refundedAtoms, priceAtoms } = charge;
  const quotedAtoms = costAtoms + subsidyAtoms;
  const finalSubsidyAtoms =
    subsidyAtoms === 0n || priceAtoms >= quotedAtoms
      ? subsidyAtoms
      : (subsidyAtoms * priceAtoms) / quotedAtoms;
  const dueAtoms = priceAtoms - finalSubsidyAtoms;
  const reductionAtoms = costAtoms - dueAtoms;
  const base = { dueAtoms, subsidyAtoms: finalSubsidyAtoms };
  if (reductionAtoms === 0n) return { ...base, status: "EXACT" as const, deltaAtoms: 0n };
  if (reductionAtoms < 0n)
    return { ...base, status: "SURCHARGED" as const, deltaAtoms: -reductionAtoms };
  if (refundedAtoms >= reductionAtoms)
    return { ...base, status: "ALREADY_REFUNDED" as const, deltaAtoms: 0n };
  return { ...base, status: "REFUNDED" as const, deltaAtoms: refundedAtoms - reductionAtoms };
}

async function addKeySpendInTx(
  tx: SQL,
  charge: OriginalChargeRow,
  windowKey: string,
  atoms: bigint,
): Promise<B.HydratedKeySpend> {
  const [row] = await tx<KeySpendRow[]>`
    INSERT INTO public.api_key_spend_buckets (api_key_id, window_key, currency, spent_atoms, spend_version)
    VALUES (${charge.api_key_id}::uuid, ${windowKey}, ${charge.customer_currency}, ${atoms.toString()}::bigint, 1)
    ON CONFLICT (api_key_id, window_key) DO UPDATE
      SET spent_atoms = public.api_key_spend_buckets.spent_atoms + EXCLUDED.spent_atoms,
          spend_version = public.api_key_spend_buckets.spend_version + 1,
          updated_at = now()
    RETURNING api_key_id, window_key, currency, spent_atoms::text, spend_version::text
  `;
  return {
    organizationId: charge.organization_id,
    apiKeyId: row!.api_key_id,
    windowKey: row!.window_key,
    currency: row!.currency,
    spentAtoms: B.toBigInt(row!.spent_atoms, "spent"),
    spendVersion: B.toBigInt(row!.spend_version, "ver"),
  };
}

async function addMemberSpendInTx(
  tx: SQL,
  charge: OriginalChargeRow,
  atoms: bigint,
): Promise<B.HydratedMemberAllocation | null> {
  const [row] = await tx<MemberAllocRow[]>`
    UPDATE public.enterprise_member_allocations
    SET spent_atoms = spent_atoms + ${atoms.toString()}::bigint,
        allocation_version = allocation_version + 1
    WHERE organization_id = ${charge.organization_id}::uuid
      AND user_id = ${charge.member_user_id}::uuid
      AND revoked_at IS NULL
    RETURNING
      organization_id, user_id, currency, allocated_atoms::text, spent_atoms::text,
      allocation_version::text,
      CASE WHEN expires_at IS NULL THEN '0'
           ELSE CEIL(EXTRACT(EPOCH FROM expires_at) * 1000)::bigint::text
      END AS expires_at_ms
  `;
  if (!row) return null;
  return {
    organizationId: row.organization_id,
    userId: row.user_id,
    currency: row.currency,
    allocatedAtoms: B.toBigInt(row.allocated_atoms, "al"),
    spentAtoms: B.toBigInt(row.spent_atoms, "sp"),
    allocationVersion: B.toBigInt(row.allocation_version, "av"),
    expiresAtMs: B.toNum(row.expires_at_ms, "exp"),
    revoked: false,
  };
}

async function surchargeInTx(
  tx: SQL,
  w: LockedWallet,
  taskId: string,
  orig: OriginalChargeRow,
  delta: bigint,
): Promise<Movement> {
  const [sub] = await tx<BucketRow[]>`
    SELECT id, remaining_atoms::text
    FROM public.subscriptions
    WHERE organization_id = ${orig.organization_id}::uuid
      AND status = 'ACTIVE'
      AND period_end > now()
    ORDER BY id ASC
    LIMIT 1
    FOR UPDATE
  `;
  const grants = await tx<BucketRow[]>`
    SELECT id, remaining_atoms::text
    FROM public.wallet_grants
    WHERE organization_id = ${orig.organization_id}::uuid
      AND remaining_atoms > 0
      AND (expires_at IS NULL OR expires_at > now())
    ORDER BY expires_at ASC NULLS LAST, id ASC
    FOR UPDATE
  `;

  const bucket = (row: BucketRow) => ({
    id: row.id,
    rem: B.toBigInt(row.remaining_atoms, "remaining_atoms"),
  });
  const subscription = sub && bucket(sub);
  const grantBuckets = grants.map(bucket);
  const draw = drawFunds(delta, subscription, grantBuckets);
  if (subscription && draw.subAtoms > 0n)
    await tx`
      UPDATE public.subscriptions
      SET remaining_atoms = ${subscription.rem.toString()}::bigint, updated_at = now()
      WHERE id = ${subscription.id}::uuid
    `;
  for (const { id, atoms } of draw.grantDraws)
    await tx`
      UPDATE public.wallet_grants
      SET remaining_atoms = remaining_atoms - ${atoms.toString()}::bigint
      WHERE id = ${id}::uuid
    `;
  const grantBreakdown: WalletTransactionGrantBreakdownItem[] = draw.grantDraws.map(
    ({ id, atoms }) => ({ grant_id: id, delta_atoms: (-atoms).toString() }),
  );
  w.cashAtoms -= draw.cashAtoms;
  w.balanceVersion += 1n;
  await tx`
    UPDATE public.wallets
    SET cash_atoms = ${w.cashAtoms.toString()}::bigint,
        balance_version = ${w.balanceVersion.toString()}::bigint,
        updated_at = now()
    WHERE organization_id = ${orig.organization_id}::uuid
  `;

  const windowKey = orig.api_key_id ? orig.spend_window_key : null;
  const adjChargeId = fastUuidV7();
  const adjRequestId = fastUuidV7();
  await tx`
    INSERT INTO public.usage_charges (
      id, request_id, created_at, organization_id, api_key_id, member_user_id, spend_window_key,
      model_id, channel_id, channel_key_id, operation, status,
      customer_currency, customer_cost_atoms, sub_deducted_atoms, grant_deducted_atoms,
      cash_deducted_atoms, supplier_currency, supplier_cost_atoms, supplier_cost_usd_atoms,
      subsidy_atoms, fx_rate_snapshot, pricing_snapshot, latency_ms
    ) VALUES (
      ${adjChargeId}::uuid,
      ${adjRequestId}::uuid,
      now(),
      ${orig.organization_id}::uuid,
      ${orig.api_key_id}::uuid,
      ${orig.member_user_id}::uuid,
      ${windowKey},
      ${orig.model_id}::uuid,
      ${orig.channel_id}::uuid,
      ${orig.channel_key_id}::uuid,
      ${orig.operation},
      'SETTLED',
      ${orig.customer_currency},
      ${delta.toString()}::bigint,
      ${draw.subAtoms.toString()}::bigint,
      ${draw.grantAtoms.toString()}::bigint,
      ${draw.cashAtoms.toString()}::bigint,
      ${orig.supplier_currency},
      0,
      0,
      0,
      ${orig.fx_rate_snapshot},
      ${tx.json({ calibrated_from_task_id: taskId })},
      0
    )
  `;

  const txId = fastUuidV7();
  await tx`
    INSERT INTO public.wallet_transactions (
      id, organization_id, idempotency_key, kind, currency,
      sub_delta_atoms, grant_delta_atoms, cash_delta_atoms,
      grant_breakdown, subscription_id, reference_type, reference_id,
      batch_count, batch_request_ids, balance_version
    ) VALUES (
      ${txId}::uuid,
      ${orig.organization_id}::uuid,
      ${`async_calibrate_charge:${taskId}`},
      'USAGE_BATCH',
      ${w.currency},
      ${(-draw.subAtoms).toString()}::bigint,
      ${(-draw.grantAtoms).toString()}::bigint,
      ${(-draw.cashAtoms).toString()}::bigint,
      ${tx.json(grantBreakdown)},
      ${draw.subAtoms > 0n ? subscription!.id : null}::uuid,
      'async_task_calibration',
      ${taskId},
      1,
      ${tx.array([adjRequestId], "TEXT")},
      ${w.balanceVersion.toString()}::bigint
    )
  `;

  return {
    transactionId: txId,
    adjustmentChargeId: adjChargeId,
    keySnap: windowKey ? await addKeySpendInTx(tx, orig, windowKey, delta) : null,
    memberSnap: orig.member_user_id ? await addMemberSpendInTx(tx, orig, delta) : null,
  };
}

export async function calibrateAsyncTaskCharge(
  db: SQL,
  quotaGuard: B.QuotaGuard | null,
  input: CalibrateAsyncTaskChargeInput,
): Promise<CalibrateAsyncTaskChargeResult> {
  if (input.actualCustomerCostAtoms !== null && input.actualCustomerCostAtoms < 0n) {
    throw new B.BillingError("INVALID_CHARGE", "Negative calibrated charge amount", 400);
  }
  const [probe] = await db<TaskProbeRow[]>`
    SELECT
      t.organization_id,
      t.charge_id,
      to_char(uc.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS charge_created_at
    FROM public.async_tasks t
    LEFT JOIN public.usage_charges uc
      ON uc.id = t.charge_id AND uc.organization_id = t.organization_id
    WHERE t.id = ${input.taskId}::uuid
    LIMIT 1
  `;
  const skipped: CalibrateAsyncTaskChargeResult = {
    status: "SKIPPED",
    initialAtoms: 0n,
    actualAtoms: input.actualCustomerCostAtoms ?? 0n,
    deltaAtoms: 0n,
    transactionId: null,
    adjustmentChargeId: null,
  };
  if (!probe) return skipped;
  const unchanged = (result: CalibrateAsyncTaskChargeResult) => ({
    result,
    orgSnap: null,
    keySnap: null,
    memberSnap: null,
  });
  const committed = await db.begin("isolation level read committed", async (tx) => {
    const lockedWallets = await lockWalletsAsc(tx, [probe.organization_id]);
    const w = lockedWallets.get(probe.organization_id)!;

    const [task] = await tx<LockedTaskRow[]>`
      SELECT id, organization_id, charge_id, status, result_json
      FROM public.async_tasks
      WHERE id = ${input.taskId}::uuid
      FOR UPDATE
    `;
    if (
      !task ||
      task.organization_id !== probe.organization_id ||
      task.status !== "SUCCEEDED" ||
      !task.charge_id
    ) {
      return unchanged(skipped);
    }

    const resultObj = readJsonObject(task.result_json) ?? {};
    const existingCal = resultObj.billing_calibration as Record<string, unknown> | undefined;
    if (existingCal && typeof existingCal === "object") {
      const readId = (value: unknown) => (typeof value === "string" ? value : null);
      return unchanged({
        status: "ALREADY_CALIBRATED",
        initialAtoms: BigInt(String(existingCal.initial_atoms ?? "0")),
        actualAtoms: BigInt(String(existingCal.actual_atoms ?? "0")),
        deltaAtoms: BigInt(String(existingCal.delta_atoms ?? "0")),
        transactionId: readId(existingCal.calibration_tx_id),
        adjustmentChargeId: readId(existingCal.calibration_charge_id),
      });
    }

    const probeChargeCreatedAt =
      probe.charge_id === task.charge_id && probe.charge_created_at
        ? probe.charge_created_at
        : null;
    const [orig] = probeChargeCreatedAt
      ? await tx<OriginalChargeRow[]>`
          SELECT
            id, organization_id, api_key_id, member_user_id, spend_window_key,
            model_id, channel_id, channel_key_id, operation, customer_currency,
            customer_cost_atoms::text, refunded_atoms::text, subsidy_atoms::text, supplier_currency,
            cache_write_5m_tokens::text,cache_write_1h_tokens::text,cache_write_12h_tokens::text,
            supplier_cost_atoms::text, supplier_cost_usd_atoms::text, fx_rate_snapshot::text,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_iso
          FROM public.usage_charges
          WHERE id = ${task.charge_id}::uuid
            AND organization_id = ${w.organizationId}::uuid
            AND created_at = ${probeChargeCreatedAt}::timestamptz
          FOR UPDATE
        `
      : await tx<OriginalChargeRow[]>`
          SELECT
            id, organization_id, api_key_id, member_user_id, spend_window_key,
            model_id, channel_id, channel_key_id, operation, customer_currency,
            customer_cost_atoms::text, refunded_atoms::text, subsidy_atoms::text, supplier_currency,
            cache_write_5m_tokens::text,cache_write_1h_tokens::text,cache_write_12h_tokens::text,
            supplier_cost_atoms::text, supplier_cost_usd_atoms::text, fx_rate_snapshot::text,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_iso
          FROM public.usage_charges
          WHERE id = ${task.charge_id}::uuid
            AND organization_id = ${w.organizationId}::uuid
          FOR UPDATE
        `;
    if (!orig) return unchanged(skipped);

    const initialAtoms = B.toBigInt(orig.customer_cost_atoms, "customer_cost_atoms");
    const recorded = {
      cacheWrite5mTokens: BigInt(orig.cache_write_5m_tokens),
      cacheWrite1hTokens: BigInt(orig.cache_write_1h_tokens),
      cacheWrite12hTokens: BigInt(orig.cache_write_12h_tokens),
      supplierCurrency: orig.supplier_currency,
      supplierCostAtoms: B.toBigInt(orig.supplier_cost_atoms, "supplier_cost_atoms"),
      supplierCostUsdAtoms: B.toBigInt(orig.supplier_cost_usd_atoms, "supplier_cost_usd_atoms"),
      subsidyAtoms: B.toBigInt(orig.subsidy_atoms, "subsidy_atoms"),
    };
    const { status, dueAtoms, subsidyAtoms, deltaAtoms } = settleFinalPrice({
      costAtoms: initialAtoms,
      subsidyAtoms: recorded.subsidyAtoms,
      refundedAtoms: B.toBigInt(orig.refunded_atoms, "refunded_atoms"),
      priceAtoms: input.actualCustomerCostAtoms ?? initialAtoms + recorded.subsidyAtoms,
    });
    await correctChargeCostsInTx(tx, orig, recorded, {
      ...recorded,
      ...input.writes,
      supplierCurrency: input.actualSupplierCurrency ?? orig.supplier_currency,
      supplierCostAtoms: input.actualSupplierCostAtoms ?? recorded.supplierCostAtoms,
      supplierCostUsdAtoms: input.actualSupplierCostUsdAtoms ?? recorded.supplierCostUsdAtoms,
      subsidyAtoms,
    });
    let movement = NO_MOVEMENT;
    if (deltaAtoms > 0n) movement = await surchargeInTx(tx, w, task.id, orig, deltaAtoms);
    if (deltaAtoms < 0n) {
      const refund = await refundUsageChargeInTx(tx, w, {
        chargeId: orig.id,
        chargeCreatedAt: orig.created_at_iso,
        amountAtoms: -deltaAtoms,
        idempotencyKey: `async_calibrate_refund:${task.id}`,
        reason: input.reason ?? "Async task final usage calibration refund",
      });
      movement = {
        transactionId: refund.transactionId,
        adjustmentChargeId: null,
        keySnap: refund.keySpendSnapshot,
        memberSnap: refund.memberAllocationSnapshot,
      };
    }

    const { transactionId, adjustmentChargeId, keySnap, memberSnap } = movement;
    const nextResult = {
      ...resultObj,
      billing_calibration: {
        status,
        initial_atoms: initialAtoms.toString(),
        ...(input.customerError ? { rc_error: input.customerError } : {}),
        ...(input.supplierError ? { sc_error: input.supplierError } : {}),
        actual_atoms: dueAtoms.toString(),
        delta_atoms: deltaAtoms.toString(),
        ...(transactionId ? { calibration_tx_id: transactionId } : {}),
        ...(adjustmentChargeId ? { calibration_charge_id: adjustmentChargeId } : {}),
        calibrated_at: new Date().toISOString(),
      },
    };
    await tx`
      UPDATE public.async_tasks
      SET result_json = ${tx.json(nextResult)}, updated_at = now()
      WHERE id = ${task.id}::uuid
    `;
    const result: CalibrateAsyncTaskChargeResult = {
      status,
      initialAtoms,
      actualAtoms: dueAtoms,
      deltaAtoms,
      transactionId,
      adjustmentChargeId,
    };
    if (deltaAtoms === 0n) return unchanged(result);
    const [orgSnap] = await readOrgBalancesInTx(tx, [task.organization_id]);
    return { result, orgSnap: orgSnap ?? null, keySnap, memberSnap };
  });

  await syncChargeSnapshots(db, quotaGuard, committed);
  return committed.result;
}
