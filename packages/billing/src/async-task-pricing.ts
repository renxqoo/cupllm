import type {
  AsyncTaskOperation,
  AsyncTaskRequestPricingContext,
  ChannelRoutingPolicy,
} from "@gateway/db";
import {
  applyCostMultiplierBps,
  compileSnapshot,
  convertAtomsToUsd,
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

export async function calibrateSucceededAsyncTask(
  db: SQL,
  quotaGuard: QuotaGuard | null,
  task: SucceededAsyncTask,
  { plan, channel, nowMs }: AsyncTaskPricing,
): Promise<boolean> {
  if (!task.charge_id || !plan.modelsByPublicId.has(task.model_public_id)) return false;
  const body = asRecord(parseJsonField<unknown>(task.result_json, null));
  if (!body || "billing_calibration" in body) return false;
  const [organization] = await db<
    { settlement_currency: SettlementCurrency; customer_group_id: string | null }[]
  >`
    SELECT settlement_currency, customer_group_id
    FROM public.organizations
    WHERE id = ${task.organization_id}::uuid
    LIMIT 1
  `;
  if (!organization) return false;

  const nowIso = new Date(nowMs).toISOString();
  const context = parseJsonField<AsyncTaskRequestPricingContext | null>(
    task.request_pricing_context,
    null,
  );
  const { attrs = {}, requestMetrics = {}, requestCustomMetrics = {} } = context ?? {};
  const createdAtMs = Date.parse(task.created_at);
  const ratedAtMs = Number.isFinite(createdAtMs) ? createdAtMs : nowMs;
  const region = channel?.routingPolicy.region;
  const match = {
    model: task.model_public_id,
    operation: task.operation,
    rated_at: Number.isFinite(createdAtMs) ? task.created_at : nowIso,
    execution_mode: task.operation === "batches" ? "BATCH" : "SYNC",
    ...(task.channel_id ? { channel_id: task.channel_id } : {}),
    ...(typeof region === "string" && region ? { region } : {}),
    ...(task.channel_key_id ? { upstream_account_id: task.channel_key_id } : {}),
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
  const { usage, reported } = readReportedUsage(body);
  if (usage.video_seconds === undefined && Number(requestMetrics.seconds) > 0)
    usage.video_seconds = requestMetrics.seconds!;
  if (
    !customer ||
    (customer.card.formula && (!context || customer.card.formula.raw.async_calibrate !== true)) ||
    !hasCalibrationEvidence(customer, body, usage, reported)
  ) {
    await markNotApplicable(db, task.id, body, nowIso);
    return false;
  }

  const evaluate = (compiled: CompiledSnapshot) =>
    evaluateCompiledSnapshotInternal(compiled, normalizeUsageForSnapshot(compiled, usage), {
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
  const supplierCost =
    supplier && applyCostMultiplierBps(evaluate(supplier), channel?.costMultiplierBps ?? 10_000);
  const result = await calibrateAsyncTaskCharge(db, quotaGuard, {
    taskId: task.id,
    actualCustomerCostAtoms: evaluate(customer),
    ...(supplier && supplierCost !== null
      ? {
          actualSupplierCostAtoms: supplierCost,
          actualSupplierCostUsdAtoms: convertAtomsToUsd(plan.pricingPlan, {
            atoms: supplierCost,
            currency: supplier.snapshot.currency,
            ratedAtMs,
            decimals: plan.currencyDecimals,
          }),
        }
      : {}),
  });
  return result.status !== "SKIPPED" && result.status !== "ALREADY_CALIBRATED";
}
