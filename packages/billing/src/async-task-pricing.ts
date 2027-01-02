import type {
  AsyncTaskOperation,
  AsyncTaskRequestPricingContext,
  ChannelRoutingPolicy,
} from "@gateway/db";
import {
  applyCostMultiplierBps,
  assertRecordableCost,
  assertRecordableUsage,
  cacheWriteBuckets,
  compileSnapshot,
  applyUsdAtomRate,
  parseDerivedPositiveRational,
  resolveUsdAtomRate,
  DomainError,
  evaluateCompiledSnapshotInternal,
  extractCustomMetrics,
  hasCustomMetric,
  hasRequiredSnapshotTokenUsage,
  normalizeUsageForSnapshot,
  parseJsonField,
  readNonNegativeDecimal,
  resolveNativeSupplierCurrency,
  resolvePricingSnapshot,
  type CompiledRatingPlan,
  type CompiledSnapshot,
  type CurrencyDecimalsMap,
  type SettlementCurrency,
} from "@gateway/kernel";
import type { SQL } from "bun";
import { calibrateAsyncTaskCharge } from "./async-task-calibration.ts";
import { report } from "./settlement-log.ts";
import type { QuotaGuard } from "./types.ts";

type Usage = Parameters<typeof normalizeUsageForSnapshot>[1];
type JsonObject = Record<string, unknown>;

export type SucceededAsyncTask = {
  readonly id: string;
  readonly organization_id: string;
  readonly channel_id: string | null;
  readonly channel_key_id: string | null;
  readonly charge_id: string | null;
  readonly model_public_id: string;
  readonly operation: AsyncTaskOperation;
  readonly result_json: JsonObject | string | null;
  readonly request_pricing_context: AsyncTaskRequestPricingContext | string | null;
  readonly created_at: string;
};

export type AsyncTaskPricing = {
  readonly plan: {
    readonly pricingPlan: CompiledRatingPlan;
    readonly currencyDecimals: CurrencyDecimalsMap;
    readonly modelsByPublicId: { has(publicId: string): boolean };
  };
  readonly channel?:
    | {
        readonly costMultiplierBps: number;
        readonly routingPolicy: ChannelRoutingPolicy | JsonObject;
      }
    | undefined;
  readonly nowMs: number;
};

const TOKEN_DIMENSIONS = [
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_write_tokens",
  "cache_write_5m_tokens",
  "cache_write_1h_tokens",
  "cache_write_12h_tokens",
  "reasoning_tokens",
  "images",
  "characters",
] as const;
const WHOLE_NUMBER = /^[0-9]+$/;

const asRecord = (raw: unknown): JsonObject | null =>
  raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as JsonObject) : null;

function readReportedUsage(body: JsonObject): { usage: Usage; reported: Set<string> } {
  const usage: Usage = { requests: "1" };
  const raw = asRecord(parseJsonField<unknown>(body.usage, null)) ?? {};
  const seconds = readNonNegativeDecimal(body.seconds ?? body.duration ?? raw.video_seconds);
  if (seconds !== undefined) usage.video_seconds = seconds;
  const audio = readNonNegativeDecimal(raw.audio_seconds);
  if (audio !== undefined) usage.audio_seconds = audio;
  const aliases: JsonObject = {
    input_tokens: raw.prompt_tokens,
    output_tokens: raw.completion_tokens,
  };
  for (const dimension of TOKEN_DIMENSIONS) {
    const value = readNonNegativeDecimal(raw[dimension] ?? aliases[dimension]);
    if (value !== undefined && WHOLE_NUMBER.test(value)) usage[dimension] = value;
  }
  const reported = new Set(Object.keys(usage));
  reported.delete("requests");
  return { usage, reported };
}

function hasCalibrationEvidence(
  compiled: CompiledSnapshot,
  body: JsonObject,
  usage: Usage,
  reported: ReadonlySet<string>,
): boolean {
  const { formula, activeDimensions } = compiled.card;
  if (!formula)
    return (
      compiled.snapshot.basis === "PROVIDER_USAGE" &&
      activeDimensions.some((dimension) => reported.has(dimension)) &&
      hasRequiredSnapshotTokenUsage(compiled.snapshot, usage)
    );
  return (
    hasCustomMetric(body, formula.customExtractors, "response") ||
    formula.expr.referencedDimensions.some((name) => reported.has(name)) ||
    (formula.expr.usesSupplierCost &&
      compiled.baselineSupplier !== null &&
      hasCalibrationEvidence(compiled.baselineSupplier, body, usage, reported))
  );
}

async function markNotApplicable(
  db: SQL,
  taskId: string,
  body: JsonObject,
  calibratedAt: string,
): Promise<void> {
  const result = {
    ...body,
    billing_calibration: { status: "NOT_APPLICABLE", calibrated_at: calibratedAt },
  };
  await db`
    UPDATE public.async_tasks
    SET result_json = ${db.json(result)}, updated_at = now()
    WHERE id = ${taskId}::uuid
      AND status = 'SUCCEEDED'
      AND (result_json IS NULL OR NOT (result_json ? 'billing_calibration'))
  `;
}

function compileOrNull(resolve: () => Parameters<typeof compileSnapshot>[0]) {
  try {
    return compileSnapshot(resolve());
  } catch (error) {
    if (error instanceof DomainError && error.code === "tariff_unavailable") return null;
    throw error;
  }
}

async function taskPricing(
  db: SQL,
  task: SucceededAsyncTask,
  context: AsyncTaskRequestPricingContext | null,
  { plan, channel, nowMs }: AsyncTaskPricing,
) {
  const pricing = context?.pricing;
  if (pricing)
    return {
      customer: pricing.customer && compileSnapshot(pricing.customer),
      supplier: pricing.supplier && compileSnapshot(pricing.supplier),
      costMultiplierBps: pricing.costMultiplierBps,
      usdRate:
        pricing.supplierUsdAtomRate && parseDerivedPositiveRational(pricing.supplierUsdAtomRate),
    };
  if (!plan.modelsByPublicId.has(task.model_public_id)) return null;
  const [organization] = await db<
    { settlement_currency: SettlementCurrency; customer_group_id: string | null }[]
  >`
    SELECT settlement_currency, customer_group_id
    FROM public.organizations
    WHERE id = ${task.organization_id}::uuid
    LIMIT 1
  `;
  if (!organization) return null;

  const attrs = context?.attrs ?? {};
  const createdAtMs = Date.parse(task.created_at);
  const ratedAtMs = Number.isFinite(createdAtMs) ? createdAtMs : nowMs;
  const region = channel?.routingPolicy.region;
  const match = {
    model: task.model_public_id,
    operation: task.operation,
    rated_at: Number.isFinite(createdAtMs) ? task.created_at : new Date(nowMs).toISOString(),
    execution_mode: task.operation === "batches" ? "BATCH" : "SYNC",
    ...(task.channel_id ? { channel_id: task.channel_id } : {}),
    ...(typeof region === "string" && region ? { region } : {}),
    ...(task.channel_key_id ? { upstream_account_id: task.channel_key_id } : {}),
    ...(context?.serviceTier ? { service_tier: context.serviceTier } : {}),
    ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
  } as const;
  const customer = compileOrNull(() =>
    resolvePricingSnapshot(plan.pricingPlan, {
      ...match,
      side: "CUSTOMER",
      currency: organization.settlement_currency,
      billing_account_id: task.organization_id,
      ...(organization.customer_group_id
        ? { customer_group_id: organization.customer_group_id }
        : {}),
    }),
  );
  const supplier = compileOrNull(() =>
    resolvePricingSnapshot(plan.pricingPlan, {
      ...match,
      side: "SUPPLIER",
      currency: resolveNativeSupplierCurrency(
        plan.pricingPlan,
        task.model_public_id,
        task.operation,
        task.channel_id ?? undefined,
        ratedAtMs,
      ),
    }),
  );
  return {
    customer,
    supplier,
    costMultiplierBps: channel?.costMultiplierBps ?? 10_000,
    usdRate:
      supplier &&
      resolveUsdAtomRate(plan.pricingPlan, {
        currency: supplier.snapshot.currency,
        ratedAtMs,
        decimals: plan.currencyDecimals,
      }),
  };
}

export async function calibrateSucceededAsyncTask(
  db: SQL,
  quotaGuard: QuotaGuard | null,
  task: SucceededAsyncTask,
  pricing: AsyncTaskPricing,
): Promise<boolean> {
  if (!task.charge_id) return false;
  const body = asRecord(parseJsonField<unknown>(task.result_json, null));
  if (!body || "billing_calibration" in body) return false;
  const nowIso = new Date(pricing.nowMs).toISOString();
  const context = parseJsonField<AsyncTaskRequestPricingContext | null>(
    task.request_pricing_context,
    null,
  );
  const { attrs = {}, requestMetrics = {}, requestCustomMetrics = {} } = context ?? {};
  const resolved = await taskPricing(db, task, context, pricing);
  if (!resolved) return false;
  const { customer, supplier, costMultiplierBps, usdRate } = resolved;
  const { usage, reported } = readReportedUsage(body);
  if (usage.video_seconds === undefined && Number(requestMetrics.seconds) > 0)
    usage.video_seconds = requestMetrics.seconds!;
  const calibrateCustomer =
    customer &&
    (!customer.card.formula || (context && customer.card.formula.raw.async_calibrate === true)) &&
    hasCalibrationEvidence(customer, body, usage, reported);

  const evaluate = (compiled: CompiledSnapshot) => {
    assertRecordableUsage(usage);
    return evaluateCompiledSnapshotInternal(compiled, normalizeUsageForSnapshot(compiled, usage), {
      attrs,
      requestMetrics,
      customMetrics: {
        ...(compiled === customer ? requestCustomMetrics : context?.supplierRequestCustomMetrics),
        ...extractCustomMetrics(body, compiled.card.formula?.customExtractors, "response"),
      },
      baselineCustomMetrics: compiled.baselineSupplier
        ? {
            ...context?.baselineRequestCustomMetrics,
            ...extractCustomMetrics(
              body,
              compiled.baselineSupplier.card.formula?.customExtractors,
              "response",
            ),
          }
        : undefined,
      collectBreakdown: false,
      requireRatedDimensions: false,
    }).total_atoms;
  };

  const supplierAdjustment = () => {
    if (!supplier || !hasCalibrationEvidence(supplier, body, usage, reported)) return null;
    try {
      const atoms = applyCostMultiplierBps(evaluate(supplier), costMultiplierBps);
      assertRecordableCost("SUPPLIER", atoms);
      const usdAtoms = applyUsdAtomRate(atoms, usdRate);
      if (usdAtoms === null)
        throw new DomainError(
          "fx_rate_unavailable",
          `No ${supplier.snapshot.currency} to USD rate is active`,
        );
      assertRecordableCost("SUPPLIER", usdAtoms);
      return {
        actualSupplierCostAtoms: atoms,
        actualSupplierCostUsdAtoms: usdAtoms,
        actualSupplierCurrency: supplier.snapshot.currency,
      };
    } catch (error) {
      report(db, {
        code: "async_task_supplier_cost_unavailable",
        subject: task.model_public_id,
        error,
        detail: { task_id: task.id },
      });
      return { supplierError: error instanceof DomainError ? error.code : "evaluation_failed" };
    }
  };
  const adjustment = supplierAdjustment();
  if (!calibrateCustomer && !adjustment) {
    await markNotApplicable(db, task.id, body, nowIso);
    return false;
  }
  let actualCustomerCostAtoms: bigint | null = null;
  let customerError: string | undefined;
  if (calibrateCustomer) {
    try {
      const atoms = evaluate(customer);
      assertRecordableCost("CUSTOMER", atoms);
      actualCustomerCostAtoms = atoms;
    } catch (error) {
      customerError = error instanceof DomainError ? error.code : "evaluation_failed";
      report(db, {
        code: "charge_unpriced",
        subject: `customer:${task.model_public_id}`,
        error,
        detail: { task_id: task.id, charge_id: task.charge_id, usage },
      });
    }
  }
  const result = await calibrateAsyncTaskCharge(db, quotaGuard, {
    taskId: task.id,
    actualCustomerCostAtoms,
    ...((actualCustomerCostAtoms !== null || adjustment?.actualSupplierCostAtoms !== undefined) &&
    (usage.cache_write_tokens !== undefined ||
      usage.cache_write_5m_tokens !== undefined ||
      usage.cache_write_1h_tokens !== undefined)
      ? { writes: cacheWriteBuckets(usage) }
      : {}),
    ...(customerError && { customerError }),
    ...adjustment,
  });
  return result.status !== "SKIPPED" && result.status !== "ALREADY_CALIBRATED";
}
