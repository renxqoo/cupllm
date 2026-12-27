import type { Usage } from "@gateway/ai/values";
import {
  BillingError,
  type SettlementItem,
  type SettlementItemResult,
  type TopUpHoldRejectReason,
  type TopUpHoldResult,
} from "@gateway/billing";
import { fastUuidV7, reportSystemEvent, type AsyncTaskRequestPricingContext } from "@gateway/db";
import {
  DomainError,
  formatRational,
  resolveUsdAtomRate,
  assertRecordableUsage,
  assertRecordableCost,
  splitCacheWrites,
  type CompiledSnapshot,
  type CostBreakdown,
} from "@gateway/kernel";
import {
  buildPricingSnapshotSummary,
  evaluateSnapshotAtoms,
  evaluateSnapshotCost,
  evaluateSupplierCost,
  formatFxNumericSnapshot,
  quoteReservationAtoms,
  readCustomMetrics,
  resolveCustomerPricingSnapshot,
  resolveSupplierPricingSnapshot,
  type JsonBody,
  type SnapshotEvalExtras,
} from "../pricing.ts";
import type { RequestFailure } from "../error-response.ts";
import { BILLING_UNAVAILABLE, HOLD_EXHAUSTED } from "./failures.ts";
import { getPlanResolutionCache } from "../pricing-cache.ts";
import type { DispatchCandidate } from "../routing.ts";
import { channelRegion } from "../routing-policy.ts";
import { publicResponseId } from "../stored-responses.ts";
import { resolveActiveFallbackSubsidy, type SubsidyReservationToken } from "../subsidy.ts";
import { learnFromTurn } from "./session-input.ts";
import {
  type FailureReleaseInput,
  type GatewayDeps,
  type RequestContext,
  type SettleSuccessInput,
} from "./types.ts";
import {
  acceptUsage,
  recordedQuantity,
  requestedOutputLimit,
  resolveUsageLimits,
  totalInput,
} from "./usage-bounds.ts";

export type RequestAccounting = {
  readonly isFinalized: boolean;
  readonly coveredAtoms: bigint;
  growHold(deltaAtoms: bigint, minBalanceAtoms?: bigint): Promise<TopUpHoldResult>;
  getCustomerSnapshot(candidate: DispatchCandidate): CompiledSnapshot | null;
  requestPricingContext(candidate: DispatchCandidate): AsyncTaskRequestPricingContext;
  setSubsidyReservation(token: SubsidyReservationToken | null): void;
  releaseSubsidyReservation(): void;
  estimateCustomerCostAtoms(candidate: DispatchCandidate, usage: Usage): bigint;
  checkpoint(input: SettleSuccessInput): Promise<RequestFailure | undefined>;
  settleSuccess(input: SettleSuccessInput): Promise<{
    chargeId: string | null;
    customerCostAtoms: bigint;
    supplierCostUsdAtoms: bigint;
    subsidyAtoms: bigint;
    usage: Usage;
  }>;
  releaseOnFailure(input: FailureReleaseInput): Promise<void>;
};

type CustomerPrice = {
  readonly customerSnap: CompiledSnapshot | null;
  readonly breakdown: CostBreakdown | null;
  readonly customerCostAtoms: bigint;
  readonly subsidyAtoms: bigint;
  readonly subsidySettled: boolean;
  readonly errors?: { readonly rc_error: string };
};

const NO_CUSTOMER_PRICE: CustomerPrice = {
  customerSnap: null,
  breakdown: null,
  customerCostAtoms: 0n,
  subsidyAtoms: 0n,
  subsidySettled: false,
};

const OUT_OF_FUNDS: ReadonlySet<TopUpHoldRejectReason> = new Set([
  "FROZEN_DEBT",
  "INSUFFICIENT_BALANCE",
  "KEY_SPEND_LIMIT_EXCEEDED",
  "MEMBER_ALLOCATION_EXCEEDED",
]);

function extractMediaUnits(usage: Usage): bigint {
  return (
    recordedQuantity(usage.images) +
    recordedQuantity(usage.audio_ms) +
    recordedQuantity(usage.video_ms) +
    recordedQuantity(usage.music_ms) +
    recordedQuantity(usage.pages)
  );
}

async function settledWithin<T>(settlement: Promise<T>, timeoutMs: number): Promise<T | null> {
  const { promise: expired, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => resolve(null), timeoutMs);
  timer.unref();
  try {
    return await Promise.race([settlement, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function createRequestAccounting(deps: GatewayDeps, ctx: RequestContext): RequestAccounting {
  const { apiKey, snapshot, primaryModel, admitted } = ctx;
  const {
    requestId,
    operation,
    serviceTier,
    pricingAttrs,
    requestMetrics,
    inputCharacters,
    clientBody,
  } = ctx.decoded;
  let finalized = false;
  let activeSubsidyToken: SubsidyReservationToken | null = null;
  let { holdAtoms, overdraftAtoms } = admitted.lease;
  let checkpointedAtoms = 0n;
  let streamRecorded = false;
  let inputCorrected = false;
  let charge: Pick<SettlementItem, "id" | "createdAt"> | undefined;
  const executionMode = operation === "batches" ? "BATCH" : "SYNC";
  const planCache = getPlanResolutionCache(snapshot.pricingPlan);

  const getCustomerSnapshot = (candidate: DispatchCandidate): CompiledSnapshot | null => {
    if (admitted.customerSnapshotsByCandidate?.has(candidate))
      return admitted.customerSnapshotsByCandidate.get(candidate) ?? null;
    if (
      !planCache.targetedUpstreamAccountIds.size &&
      !planCache.targetedChannelIds.size &&
      !planCache.hasRegionModifiers &&
      admitted.customerSnapshotsByModelId.has(candidate.model.id)
    )
      return admitted.customerSnapshotsByModelId.get(candidate.model.id) ?? null;
    return resolveCustomerPricingSnapshot({
      plan: snapshot.pricingPlan,
      modelPublicId: candidate.model.publicId,
      operation,
      currency: apiKey.orgSettlementCurrency,
      ratedAtIso: admitted.admittedAtIso,
      ratedAtMs: admitted.admittedAtMs,
      organizationId: apiKey.organizationId,
      customerGroupId: apiKey.customerGroupId,
      channelId: candidate.route.channelId,
      executionMode,
      serviceTier,
      region: channelRegion(candidate.route.channel),
      upstreamAccountId: candidate.channelKey.id,
      attrs: pricingAttrs,
    });
  };

  const getSupplierSnapshot = (candidate: DispatchCandidate) =>
    resolveSupplierPricingSnapshot({
      plan: snapshot.pricingPlan,
      modelPublicId: candidate.model.publicId,
      operation,
      ratedAtIso: admitted.admittedAtIso,
      ratedAtMs: admitted.admittedAtMs,
      channelId: candidate.route.channelId,
      executionMode,
      serviceTier,
      region: channelRegion(candidate.route.channel),
      upstreamAccountId: candidate.channelKey.id,
      attrs: pricingAttrs,
    });

  const reportUsageConflict = (candidate: DispatchCandidate, reason: string) => {
    deps.metrics.recordUsageConflict(candidate.route.channelId);
    ctx.notices.push({ code: "usage_conflict", detail: reason });
  };
  const buildEvalExtras = (
    compiled: CompiledSnapshot,
    responseBody?: JsonBody,
  ): SnapshotEvalExtras => ({
    requestMetrics,
    customMetrics: readCustomMetrics(compiled, clientBody, responseBody),
    baselineCustomMetrics: compiled.baselineSupplier
      ? readCustomMetrics(compiled.baselineSupplier, clientBody, responseBody)
      : undefined,
    attrs: pricingAttrs,
    outputBound: requestedOutputLimit(admitted, ctx.decoded),
  });

  const resolveCustomerCost = (candidate: DispatchCandidate, usage: Usage): bigint => {
    const customerSnap = getCustomerSnapshot(candidate);
    if (!customerSnap) return 0n;
    return evaluateSnapshotAtoms(
      customerSnap,
      usage,
      inputCharacters,
      buildEvalExtras(customerSnap),
    );
  };

  const reportUnpriced = (
    side: "customer" | "supplier",
    { candidate, usage }: SettleSuccessInput,
    error: unknown,
  ): void => {
    deps.metrics.recordUnpricedCharge(side);
    ctx.notices.push({
      code: side === "customer" ? "customer_unpriced" : "supplier_unpriced",
      detail: error instanceof Error ? error.message : String(error),
    });
    reportSystemEvent(deps.db, {
      service: "gateway",
      code: "charge_unpriced",
      subject: `${side}:${candidate.model.publicId}`,
      error,
      detail: {
        side,
        request_id: requestId,
        organization_id: apiKey.organizationId,
        channel_id: candidate.route.channelId,
        usage,
      },
    });
  };
  const pricingErrorCode = (error: unknown): string =>
    error instanceof DomainError ? error.code : "evaluation_failed";

  const priceCustomer = async (
    input: SettleSuccessInput,
    reservedToken: SubsidyReservationToken | null,
    commit: boolean,
    resolvedCustomer: CompiledSnapshot | null,
  ): Promise<CustomerPrice> => {
    const { candidate, primaryCandidate, usage, responseBody } = input;
    const customerSnap = resolvedCustomer;
    if (!customerSnap) return NO_CUSTOMER_PRICE;
    assertRecordableUsage(usage);
    const evalExtras = buildEvalExtras(customerSnap, responseBody);
    const breakdown =
      customerSnap.card.cliff !== null
        ? evaluateSnapshotCost(customerSnap, usage, inputCharacters, evalExtras)
        : null;
    const fullCostAtoms =
      breakdown?.total_atoms ??
      evaluateSnapshotAtoms(customerSnap, usage, inputCharacters, evalExtras);
    assertRecordableCost("CUSTOMER", fullCostAtoms);
    const price = {
      ...NO_CUSTOMER_PRICE,
      customerSnap,
      breakdown,
      customerCostAtoms: fullCostAtoms,
    };
    if (!primaryCandidate || primaryCandidate.route.id === candidate.route.id) return price;
    const subsidy = resolveActiveFallbackSubsidy(
      primaryCandidate.route,
      candidate.route,
      apiKey.organizationId,
    );
    const primarySnap = subsidy ? getCustomerSnapshot(primaryCandidate) : null;
    if (!subsidy || !primarySnap) return price;
    const primaryCostAtoms = evaluateSnapshotAtoms(
      primarySnap,
      usage,
      inputCharacters,
      buildEvalExtras(primarySnap, responseBody),
    );
    const diff = fullCostAtoms > primaryCostAtoms ? fullCostAtoms - primaryCostAtoms : 0n;
    let subsidyAtoms = 0n;
    if (!commit) {
      const reservedAtoms = reservedToken?.amountAtoms ?? 0n;
      subsidyAtoms = diff < reservedAtoms ? diff : reservedAtoms;
    } else if (reservedToken) {
      subsidyAtoms = await deps.subsidyTracker.settle(reservedToken, diff, deps.nowMs());
    } else if (diff > 0n) {
      subsidyAtoms = await deps.subsidyTracker.tryConsume(
        subsidy.policy,
        subsidy.budgetKey,
        diff,
        deps.nowMs(),
      );
    }
    return {
      ...price,
      customerCostAtoms: fullCostAtoms - subsidyAtoms,
      subsidyAtoms,
      subsidySettled: reservedToken !== null,
    };
  };

  const priceSupplier = (input: SettleSuccessInput, commit: boolean) => {
    const unpriced = {
      supplierSnap: null,
      supplierCurrency: "USD",
      supplierCostAtoms: 0n,
      supplierCostUsdAtoms: 0n,
      errors: undefined,
    };
    let supplierSnap: CompiledSnapshot | null = null;
    try {
      supplierSnap = getSupplierSnapshot(input.candidate);
      if (!supplierSnap) return unpriced;
      assertRecordableUsage(input.usage);
      const cost = evaluateSupplierCost({
        plan: snapshot.pricingPlan,
        supplierSnapshot: supplierSnap,
        usage: input.usage,
        costMultiplierBps: input.candidate.route.channel.costMultiplierBps,
        ratedAtMs: admitted.admittedAtMs,
        currencyDecimals: snapshot.currencyDecimals,
        inputCharacters,
        evalExtras: buildEvalExtras(supplierSnap, input.responseBody),
      });
      assertRecordableCost("SUPPLIER", cost.supplierCostAtoms);
      if (cost.supplierCostUsdAtoms === null) {
        const error = new DomainError(
          "fx_rate_unavailable",
          `No ${cost.supplierCurrency} to USD rate is active`,
        );
        if (commit) reportUnpriced("supplier", input, error);
        return {
          ...unpriced,
          ...cost,
          supplierSnap,
          supplierCostUsdAtoms: 0n,
          errors: { sc_error: error.code },
        };
      }
      const { supplierCostUsdAtoms } = cost;
      assertRecordableCost("SUPPLIER", supplierCostUsdAtoms);
      return { ...unpriced, ...cost, supplierSnap, supplierCostUsdAtoms };
    } catch (error) {
      if (commit) reportUnpriced("supplier", input, error);
      return {
        ...unpriced,
        supplierSnap,
        supplierCurrency: supplierSnap?.snapshot.currency ?? "USD",
        errors: { sc_error: pricingErrorCode(error) },
      };
    }
  };

  const growHold = async (deltaAtoms: bigint, minBalanceAtoms = 0n): Promise<TopUpHoldResult> => {
    const topUp = await deps.quotaGuard.topUpHold(apiKey.organizationId, requestId, deltaAtoms, {
      minBalanceAtoms,
      spendLimitAtoms: apiKey.spendLimitAtoms,
    });
    if (topUp.status === "OK") holdAtoms = topUp.newHoldAtoms;
    return topUp;
  };

  const upcomingOutputAtoms = (
    { candidate, reservedOutputTokens = 0 }: SettleSuccessInput,
    usage: Usage,
  ): { readonly generated: bigint; readonly segments: readonly bigint[] } | null => {
    const { effectiveOutputBound: limit, heldOutputBound: segment } = admitted;
    if (limit === "ceiling" || segment === "ceiling" || segment >= limit) return null;
    const counted = Number(recordedQuantity(usage.output_tokens));
    const generated = Math.max(counted, Math.min(reservedOutputTokens, limit));
    const priced = (output: number) =>
      resolveCustomerCost(candidate, { ...usage, output_tokens: String(output) });
    const costAtoms = priced(counted);
    return {
      generated: priced(generated) - costAtoms,
      segments: [segment, segment / 2, segment / 4].map(
        (tokens) =>
          priced(Math.max(generated, Math.min(limit, generated + Math.ceil(tokens)))) - costAtoms,
      ),
    };
  };

  const coverCost = async (
    costAtoms: bigint,
    answer: SettleSuccessInput,
    usage: Usage,
  ): Promise<RequestFailure | undefined> => {
    const growthAtoms = costAtoms > checkpointedAtoms ? costAtoms - checkpointedAtoms : 0n;
    checkpointedAtoms = costAtoms;
    const deficit = costAtoms - holdAtoms - overdraftAtoms;
    const upcoming = upcomingOutputAtoms(answer, usage);
    const minimum = deficit + (upcoming && upcoming.generated > 0n ? upcoming.generated : 0n);
    if (minimum + growthAtoms <= 0n) return;
    for (const aheadAtoms of upcoming?.segments ?? [growthAtoms]) {
      if (deficit + aheadAtoms <= minimum || deficit + aheadAtoms <= 0n) continue;
      const topUp = await growHold(deficit + aheadAtoms);
      if (topUp.status === "OK") return;
      if (!OUT_OF_FUNDS.has(topUp.reason)) return BILLING_UNAVAILABLE;
    }
    if (minimum <= 0n) return;
    const topUp = await growHold(minimum);
    if (topUp.status === "OK") return;
    return OUT_OF_FUNDS.has(topUp.reason) ? HOLD_EXHAUSTED : BILLING_UNAVAILABLE;
  };

  const releaseUnusedInput = async (
    { candidate, measuredInput, usage: reported, reservedOutputTokens = 0 }: SettleSuccessInput,
    usage: Usage,
    chargedAtoms: bigint,
  ): Promise<void> => {
    const { heldOutputBound, reservationMeasurement } = admitted;
    if (
      inputCorrected ||
      !measuredInput ||
      usage !== reported ||
      activeSubsidyToken ||
      heldOutputBound === "ceiling" ||
      reservedOutputTokens > heldOutputBound ||
      reservationMeasurement.authorizedHostedTools?.size
    )
      return;
    const inputTokens = Number(totalInput(usage));
    if (inputTokens * 2 < ctx.decoded.estimatedInputTokens) return;
    inputCorrected = true;
    const customerSnap = getCustomerSnapshot(candidate);
    if (!customerSnap || customerSnap.card.formula) return;
    const measurement = {
      ...reservationMeasurement,
      estimatedInputTokens: inputTokens,
    };
    const outputAtoms =
      quoteReservationAtoms(customerSnap, measurement, heldOutputBound) -
      quoteReservationAtoms(customerSnap, measurement, 0);
    const inputUsage: Usage = { ...usage, output_tokens: "0" };
    delete inputUsage.reasoning_tokens;
    const neededAtoms = resolveCustomerCost(candidate, inputUsage) + outputAtoms;
    const targetAtoms = neededAtoms > chargedAtoms ? neededAtoms : chargedAtoms;
    if (targetAtoms >= holdAtoms + overdraftAtoms) return;
    const held = await deps.quotaGuard.shrinkHold(apiKey.organizationId, requestId, targetAtoms);
    if (held) ({ holdAtoms, overdraftAtoms } = held);
  };

  const buildCharge = async (
    answer: SettleSuccessInput,
    reservedToken: SubsidyReservationToken | null,
    commit: boolean,
  ) => {
    const accepted = acceptUsage(
      answer.usage,
      resolveUsageLimits(admitted, ctx.decoded, answer.candidate.model),
      answer.estimateOutput,
    );
    const input = { ...answer, usage: accepted.usage };
    const conflict = accepted.conflict ?? answer.usageConflict?.message;
    if (commit && conflict) reportUsageConflict(input.candidate, conflict);
    charge ??= {
      id: input.chargeId ?? fastUuidV7(),
      ...(commit ? {} : { createdAt: new Date().toISOString() }),
    };
    const resolvedCustomer = getCustomerSnapshot(input.candidate);
    const price = await priceCustomer(input, reservedToken, commit, resolvedCustomer).catch(
      (error: unknown) => {
        if (commit) reportUnpriced("customer", input, error);
        return {
          ...NO_CUSTOMER_PRICE,
          customerSnap: resolvedCustomer,
          errors: { rc_error: pricingErrorCode(error) },
        };
      },
    );
    const { customerSnap, customerCostAtoms, subsidyAtoms } = price;
    const supplier = priceSupplier(input, commit);
    const pricingSnapshot = {
      ...buildPricingSnapshotSummary(customerSnap, supplier.supplierSnap, price.breakdown),
      ...price.errors,
      ...supplier.errors,
      ...(conflict ? { usage_conflict: conflict } : {}),
      ...(accepted.reported ? { reported_usage: accepted.reported } : {}),
      ...(price.errors || supplier.errors
        ? {
            usage: input.usage,
            request_metrics: requestMetrics,
            input_characters: inputCharacters,
            customer_metrics:
              customerSnap && readCustomMetrics(customerSnap, clientBody, input.responseBody),
            supplier_metrics:
              supplier.supplierSnap &&
              readCustomMetrics(supplier.supplierSnap, clientBody, input.responseBody),
            baseline_metrics:
              customerSnap?.baselineSupplier &&
              readCustomMetrics(customerSnap.baselineSupplier, clientBody, input.responseBody),
          }
        : {}),
    };
    const fxRateSnapshot = formatFxNumericSnapshot(customerSnap?.snapshot.fx_rate ?? null);

    const writes = splitCacheWrites(input.usage);
    const cacheWrite5m = recordedQuantity(
      writes.cache_write_5m_tokens ?? writes.cache_write_tokens,
    );
    const cacheWrite1h = recordedQuantity(writes.cache_write_1h_tokens);

    const item: SettlementItem = {
      ...charge,
      requestId,
      organizationId: apiKey.organizationId,
      apiKeyId: apiKey.id,
      memberUserId: apiKey.memberUserId,
      spendWindowKey: admitted.lease.spendWindowKey,
      modelId: input.candidate.model.id,
      channelId: input.candidate.route.channelId,
      channelKeyId: input.candidate.channelKey.id,
      operation,
      status: "SETTLED",
      inputTokens: recordedQuantity(input.usage.input_tokens),
      outputTokens: recordedQuantity(input.usage.output_tokens),
      cacheReadTokens: recordedQuantity(input.usage.cached_input_tokens),
      cacheWrite5mTokens: cacheWrite5m,
      cacheWrite1hTokens: cacheWrite1h,
      reasoningTokens: recordedQuantity(input.usage.reasoning_tokens),
      mediaUnits: extractMediaUnits(input.usage),
      customerCurrency: apiKey.orgSettlementCurrency,
      customerCostAtoms,
      supplierCurrency: supplier.supplierCurrency,
      supplierCostAtoms: supplier.supplierCostAtoms,
      supplierCostUsdAtoms: supplier.supplierCostUsdAtoms,
      subsidyAtoms,
      fxRateSnapshot,
      pricingSnapshot: Object.keys(pricingSnapshot).length > 0 ? pricingSnapshot : null,
      responseId: ctx.decoded.storedTurn
        ? publicResponseId(ctx.decoded.storedTurn.id)
        : (input.responseId ?? null),
      latencyMs: Math.max(0, Math.trunc(input.latencyMs)),
      ttftMs:
        input.ttftMs !== undefined && input.ttftMs !== null
          ? Math.max(0, Math.trunc(input.ttftMs))
          : null,
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
    };
    return { item, price, supplier, usage: accepted.usage };
  };

  const releaseHold = () =>
    deps.quotaGuard.releaseHold(apiKey.organizationId, requestId).catch(() => undefined);

  const recoveryOwnsHold = (result: SettlementItemResult) =>
    streamRecorded &&
    (result.errorCode === "settlement_claimed" || result.errorCode === BILLING_UNAVAILABLE.code);

  const finishLater = async (settlement: Promise<SettlementItemResult>): Promise<void> => {
    try {
      const result = await settlement;
      if (result.status === "ERROR" && !recoveryOwnsHold(result)) await releaseHold();
    } catch {
      await releaseHold();
    } finally {
      admitted.stopRenew();
    }
  };

  return {
    get isFinalized() {
      return finalized;
    },

    get coveredAtoms() {
      return holdAtoms + overdraftAtoms;
    },

    growHold,

    getCustomerSnapshot,

    requestPricingContext(candidate) {
      const customer = getCustomerSnapshot(candidate);
      const supplier = getSupplierSnapshot(candidate);
      const usdRate =
        supplier &&
        resolveUsdAtomRate(snapshot.pricingPlan, {
          currency: supplier.snapshot.currency,
          ratedAtMs: admitted.admittedAtMs,
          decimals: snapshot.currencyDecimals,
        });
      return {
        pricing: {
          customer: customer?.snapshot ?? null,
          supplier: supplier?.snapshot ?? null,
          supplierUsdAtomRate: usdRate && formatRational(usdRate),
          costMultiplierBps: candidate.route.channel.costMultiplierBps,
        },
        serviceTier,
        attrs: pricingAttrs,
        requestMetrics,
        requestCustomMetrics: customer ? readCustomMetrics(customer, clientBody) : undefined,
        baselineRequestCustomMetrics: customer?.baselineSupplier
          ? readCustomMetrics(customer.baselineSupplier, clientBody)
          : undefined,
        supplierRequestCustomMetrics: supplier
          ? readCustomMetrics(supplier, clientBody)
          : undefined,
      };
    },

    setSubsidyReservation(token: SubsidyReservationToken | null) {
      if (activeSubsidyToken) {
        void deps.subsidyTracker.release(activeSubsidyToken);
      }
      activeSubsidyToken = token;
    },

    releaseSubsidyReservation() {
      if (activeSubsidyToken) {
        void deps.subsidyTracker.release(activeSubsidyToken);
        activeSubsidyToken = null;
      }
    },

    estimateCustomerCostAtoms: resolveCustomerCost,

    async checkpoint(input) {
      if (finalized) return undefined;
      const { item, price, usage } = await buildCharge(
        { ...input, errorCode: "gateway_interrupted" },
        activeSubsidyToken,
        false,
      );
      if (finalized) return undefined;
      const [recorded, fundingFailure] = await Promise.all([
        deps.settlementBatcher.checkpoint(item).catch(() => false),
        coverCost(price.customerCostAtoms, input, usage).catch(() => BILLING_UNAVAILABLE),
      ]);
      if (!recorded) return BILLING_UNAVAILABLE;
      streamRecorded = true;
      if (!fundingFailure && !finalized)
        await releaseUnusedInput(input, usage, price.customerCostAtoms).catch(() => undefined);
      return fundingFailure;
    },

    async settleSuccess(input: SettleSuccessInput) {
      if (finalized) {
        return {
          chargeId: null,
          customerCostAtoms: 0n,
          supplierCostUsdAtoms: 0n,
          subsidyAtoms: 0n,
          usage: input.usage,
        };
      }
      finalized = true;
      const reservedToken = activeSubsidyToken;
      activeSubsidyToken = null;
      let subsidySettled = false;
      let metricRecorded = false;
      let pending = false;
      let preserveHold = false;
      try {
        const { item, price, supplier, usage } = await buildCharge(input, reservedToken, true);
        subsidySettled = price.subsidySettled;
        if (admitted.session && usage === input.usage)
          learnFromTurn(deps, ctx, { ...input, session: admitted.session });
        const { customerCostAtoms, subsidyAtoms } = price;

        const costs = {
          customerCostAtoms,
          supplierCostUsdAtoms: supplier.supplierCostUsdAtoms,
          subsidyAtoms,
          usage,
        };
        const journaled = Promise.withResolvers<null>();
        const settlement = deps.settlementBatcher.submit(
          item,
          () => journaled.resolve(null),
          streamRecorded ? "stream" : undefined,
        );
        const result =
          (await settledWithin(settlement, deps.config.settlementTimeoutMs)) ??
          (await Promise.race([settlement, journaled.promise]));
        if (!result) {
          pending = true;
          deps.metrics.recordSettlementBatch(false);
          void finishLater(settlement);
          metricRecorded = true;
          return { chargeId: item.id ?? null, ...costs };
        }
        metricRecorded = true;
        deps.metrics.recordSettlementBatch(result.status !== "ERROR");
        if (recoveryOwnsHold(result)) {
          preserveHold = true;
          throw new BillingError(
            BILLING_UNAVAILABLE.code,
            BILLING_UNAVAILABLE.message,
            BILLING_UNAVAILABLE.status,
          );
        }
        if (result.status === "ERROR") {
          throw new BillingError(
            result.errorCode ?? "SETTLEMENT_ERROR",
            result.error ?? "Settlement failed",
            503,
          );
        }
        return { chargeId: result.chargeId ?? item.id ?? null, ...costs };
      } catch (error) {
        if (!metricRecorded) deps.metrics.recordSettlementBatch(false);
        if (!pending && !preserveHold) await releaseHold();
        if (error instanceof BillingError) throw error;
        throw new BillingError(
          "SETTLEMENT_ERROR",
          error instanceof Error ? error.message : "Settlement failed",
          503,
          { cause: error },
        );
      } finally {
        if (reservedToken && !subsidySettled) {
          void deps.subsidyTracker.release(reservedToken);
        }
        if (!pending) admitted.stopRenew();
      }
    },

    async releaseOnFailure(input: FailureReleaseInput) {
      if (finalized) return;
      finalized = true;
      if (activeSubsidyToken) {
        void deps.subsidyTracker.release(activeSubsidyToken);
        activeSubsidyToken = null;
      }
      try {
        const shouldLogRow =
          input.recordErrorCharge === true || deps.config.requestLogMode === "all";
        if (shouldLogRow) {
          const customerSnap = input.candidate ? getCustomerSnapshot(input.candidate) : null;
          const item: SettlementItem = {
            requestId,
            organizationId: apiKey.organizationId,
            apiKeyId: apiKey.id,
            memberUserId: apiKey.memberUserId,
            spendWindowKey: admitted.lease.spendWindowKey,
            modelId: input.candidate?.model.id ?? primaryModel.id,
            channelId: input.candidate?.route.channelId ?? null,
            channelKeyId: input.candidate?.channelKey.id ?? null,
            operation,
            status: "ERROR",
            customerCurrency: apiKey.orgSettlementCurrency,
            customerCostAtoms: 0n,
            supplierCurrency: "USD",
            supplierCostAtoms: 0n,
            supplierCostUsdAtoms: 0n,
            subsidyAtoms: 0n,
            fxRateSnapshot: formatFxNumericSnapshot(customerSnap?.snapshot.fx_rate ?? null),
            pricingSnapshot: null,
            latencyMs: Math.max(0, Math.trunc(input.latencyMs)),
            errorCode: input.errorCode,
          };
          const recorded = await settledWithin(
            deps.settlementBatcher.submit(item),
            deps.config.settlementTimeoutMs,
          ).catch(() => null);
          if (!recorded) await releaseHold();
        } else {
          await releaseHold();
        }
      } finally {
        admitted.stopRenew();
      }
    },
  };
}
