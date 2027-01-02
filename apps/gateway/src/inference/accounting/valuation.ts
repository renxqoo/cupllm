import { hidesNoOutput } from "@gateway/ai";
import type { Usage } from "@gateway/ai/values";
import type { SettlementItem } from "@gateway/billing";
import {
  nullablePgText,
  reportSystemEvent,
  type AsyncTaskRequestPricingContext,
  type PricingSnapshotSummary,
} from "@gateway/db";
import {
  assertRecordableCost,
  assertRecordableUsage,
  DomainError,
  formatRational,
  extractCustomMetrics,
  resolveUsdAtomRate,
  cacheWriteBuckets,
  type CompiledSnapshot,
  type CostBreakdown,
} from "@gateway/kernel";
import {
  buildPricingSnapshotSummary,
  evaluateSnapshotAtoms,
  evaluateSnapshotCost,
  evaluateSupplierCost,
  formatFxNumericSnapshot,
  readCustomMetrics,
  resolveCustomerPricingSnapshot,
  resolveSupplierPricingSnapshot,
  type JsonBody,
  type SnapshotEvalExtras,
} from "../../pricing.ts";
import { getPlanResolutionCache } from "../../pricing-cache.ts";
import type { DispatchCandidate } from "../../routing.ts";
import { channelRegion } from "../../routing-policy.ts";
import { publicResponseId } from "../../stored-responses.ts";
import { resolveActiveFallbackSubsidy, type SubsidyReservationToken } from "../../subsidy.ts";
import type {
  FailureReleaseInput,
  GatewayDeps,
  RequestContext,
  SettleSuccessInput,
} from "../types.ts";
import {
  acceptUsage,
  recordedQuantity,
  requestedOutputLimit,
  resolveUsageLimits,
  type UsageLimits,
} from "../usage-bounds.ts";

export type CustomerPrice = {
  readonly customerSnap: CompiledSnapshot | null;
  readonly breakdown: CostBreakdown | null;
  readonly customerCostAtoms: bigint;
  readonly subsidyAtoms: bigint;
  readonly subsidySettled: boolean;
  readonly errors?: { readonly rc_error: string };
};

export type SupplierPrice = {
  readonly supplierSnap: CompiledSnapshot | null;
  readonly supplierCurrency: string;
  readonly supplierCostAtoms: bigint;
  readonly supplierCostUsdAtoms: bigint;
  readonly errors?: { readonly sc_error: string } | undefined;
};

export type BuiltCharge = {
  readonly item: SettlementItem;
  readonly price: CustomerPrice;
  readonly supplier: SupplierPrice;
  readonly usage: Usage;
};

export type RequestValuation = {
  getCustomerSnapshot(candidate: DispatchCandidate): CompiledSnapshot | null;
  openStreamMetrics(
    candidate: DispatchCandidate,
    primary?: DispatchCandidate,
  ): ((body: JsonBody | undefined) => void) | undefined;
  resolveAcceptedUsage(input: SettleSuccessInput): Usage;
  estimateCustomerCostAtoms(candidate: DispatchCandidate, usage: Usage): bigint;
  requestPricingContext(candidate: DispatchCandidate): AsyncTaskRequestPricingContext;
  buildCharge(input: {
    readonly answer: SettleSuccessInput;
    readonly reservedToken: SubsidyReservationToken | null;
    readonly commit: boolean;
    readonly resolveChargeIdentity: (
      chargeId: string | undefined,
      commit: boolean,
    ) => Pick<SettlementItem, "id" | "createdAt">;
  }): Promise<BuiltCharge>;
  buildErrorChargeItem(input: FailureReleaseInput): SettlementItem;
};

const NO_CUSTOMER_PRICE: CustomerPrice = {
  customerSnap: null,
  breakdown: null,
  customerCostAtoms: 0n,
  subsidyAtoms: 0n,
  subsidySettled: false,
};

function extractMediaUnits(usage: Usage): bigint {
  return (
    recordedQuantity(usage.images) +
    recordedQuantity(usage.audio_ms) +
    recordedQuantity(usage.video_ms) +
    recordedQuantity(usage.music_ms) +
    recordedQuantity(usage.pages)
  );
}

function pricingErrorCode(error: unknown): string {
  return error instanceof DomainError ? error.code : "evaluation_failed";
}

export function createRequestValuation(deps: GatewayDeps, ctx: RequestContext): RequestValuation {
  const { apiKey, snapshot, primaryModel, admitted } = ctx;
  const {
    requestId,
    operation,
    serviceTier,
    pricingAttrs,
    requestMetrics,
    inputCharacters,
    clientBody,
    reservationMeasurement,
  } = ctx.decoded;
  const customRequestBody: JsonBody = reservationMeasurement?.requestBody ?? clientBody;
  const executionMode = operation === "batches" ? "BATCH" : "SYNC";
  const planCache = getPlanResolutionCache(snapshot.pricingPlan);
  const outputBound = requestedOutputLimit(admitted, ctx.decoded);
  const storedResponseId = ctx.decoded.storedTurn
    ? publicResponseId(ctx.decoded.storedTurn.id)
    : null;
  const customerSnapCache = new Map<DispatchCandidate, CompiledSnapshot | null>();
  const supplierSnapCache = new Map<DispatchCandidate, CompiledSnapshot | null>();
  const fxSnapshotCache = new Map<CompiledSnapshot | null, string | null>();
  const requestEvalExtrasCache = new Map<CompiledSnapshot, SnapshotEvalExtras>();
  const usageLimitsByCandidate = new Map<DispatchCandidate, UsageLimits | null>();
  const baseSummaryCache = new Map<
    DispatchCandidate,
    {
      readonly customerSnap: CompiledSnapshot | null;
      readonly supplierSnap: CompiledSnapshot | null;
      readonly summary: PricingSnapshotSummary | null;
    }
  >();

  const getCustomerSnapshot = (candidate: DispatchCandidate): CompiledSnapshot | null => {
    if (customerSnapCache.has(candidate)) return customerSnapCache.get(candidate) ?? null;
    let resolved: CompiledSnapshot | null;
    if (admitted.customerSnapshotsByCandidate?.has(candidate)) {
      resolved = admitted.customerSnapshotsByCandidate.get(candidate) ?? null;
    } else if (
      !planCache.targetedUpstreamAccountIds.size &&
      !planCache.targetedChannelIds.size &&
      !planCache.hasRegionModifiers &&
      admitted.customerSnapshotsByModelId.has(candidate.model.id)
    ) {
      resolved = admitted.customerSnapshotsByModelId.get(candidate.model.id) ?? null;
    } else {
      resolved = resolveCustomerPricingSnapshot({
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
    }
    customerSnapCache.set(candidate, resolved);
    return resolved;
  };

  const getSupplierSnapshot = (candidate: DispatchCandidate): CompiledSnapshot | null => {
    if (supplierSnapCache.has(candidate)) return supplierSnapCache.get(candidate) ?? null;
    const resolved = resolveSupplierPricingSnapshot({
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
    supplierSnapCache.set(candidate, resolved);
    return resolved;
  };

  const getFxRateSnapshot = (customerSnap: CompiledSnapshot | null): string | null => {
    if (fxSnapshotCache.has(customerSnap)) return fxSnapshotCache.get(customerSnap) ?? null;
    const formatted = formatFxNumericSnapshot(customerSnap?.snapshot.fx_rate ?? null);
    fxSnapshotCache.set(customerSnap, formatted);
    return formatted;
  };

  const getUsageLimits = (candidate: DispatchCandidate): UsageLimits | null => {
    if (usageLimitsByCandidate.has(candidate)) return usageLimitsByCandidate.get(candidate) ?? null;
    const allowsHiddenReasoning = !hidesNoOutput(
      candidate.route.binding,
      operation,
      ctx.decoded.isStream,
      clientBody,
    );
    const limits = resolveUsageLimits(admitted, ctx.decoded, candidate.model, {
      allowsHiddenReasoning,
    });
    usageLimitsByCandidate.set(candidate, limits);
    return limits;
  };

  const getBasePricingSummary = (
    candidate: DispatchCandidate,
    customerSnap: CompiledSnapshot | null,
    supplierSnap: CompiledSnapshot | null,
  ): PricingSnapshotSummary | null => {
    const cached = baseSummaryCache.get(candidate);
    if (cached && cached.customerSnap === customerSnap && cached.supplierSnap === supplierSnap) {
      return cached.summary;
    }
    const summary = buildPricingSnapshotSummary(customerSnap, supplierSnap, null);
    baseSummaryCache.set(candidate, { customerSnap, supplierSnap, summary });
    return summary;
  };

  const reportUsageConflict = (candidate: DispatchCandidate, reason: string) => {
    deps.metrics.recordUsageConflict(candidate.route.channelId);
    ctx.notices.push({ code: "usage_conflict", detail: reason });
  };

  let streamMetrics: Map<CompiledSnapshot, Record<string, string>> | undefined;

  const openStreamMetrics: RequestValuation["openStreamMetrics"] = (candidate, primary) => {
    if (streamMetrics) {
      requestEvalExtrasCache.clear();
      streamMetrics = undefined;
    }
    const sources = [getCustomerSnapshot(candidate)];
    if (primary && primary !== candidate) sources.push(getCustomerSnapshot(primary));
    try {
      sources.push(getSupplierSnapshot(candidate));
    } catch {}
    for (const source of sources) {
      for (const snap of [source, source?.baselineSupplier]) {
        const extractors = snap?.card.formula?.customExtractors;
        if (!snap || !extractors?.some((field) => field.source === "response")) continue;
        streamMetrics ??= new Map();
        streamMetrics.set(snap, extractCustomMetrics(undefined, extractors, "response"));
      }
    }
    const metrics = streamMetrics;
    if (!metrics) return undefined;
    requestEvalExtrasCache.clear();
    return (body) => {
      if (!body) return;
      for (const [snap, prior] of metrics) {
        metrics.set(
          snap,
          extractCustomMetrics(body, snap.card.formula!.customExtractors, "response", prior),
        );
      }
      requestEvalExtrasCache.clear();
    };
  };

  const measuredMetrics = (compiled: CompiledSnapshot, responseBody?: JsonBody) => {
    const metrics = readCustomMetrics(compiled, customRequestBody, responseBody);
    const streamed = responseBody === undefined && streamMetrics?.get(compiled);
    return streamed ? { ...metrics, ...streamed } : metrics;
  };

  const buildEvalExtras = (
    compiled: CompiledSnapshot,
    responseBody?: JsonBody,
  ): SnapshotEvalExtras => {
    const cached = responseBody === undefined && requestEvalExtrasCache.get(compiled);
    if (cached) return cached;
    const extras = {
      requestMetrics,
      customMetrics: measuredMetrics(compiled, responseBody),
      baselineCustomMetrics: compiled.baselineSupplier
        ? measuredMetrics(compiled.baselineSupplier, responseBody)
        : undefined,
      attrs: pricingAttrs,
      outputBound,
    };
    if (responseBody === undefined) requestEvalExtrasCache.set(compiled, extras);
    return extras;
  };

  const resolveAcceptedUsage = (input: SettleSuccessInput): Usage =>
    acceptUsage(
      input.usage,
      getUsageLimits(input.candidate),
      input.estimateOutput,
      input.deliveredOutput,
    ).usage;

  const estimateCustomerCostAtoms = (candidate: DispatchCandidate, usage: Usage): bigint => {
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

  const priceSupplier = (input: SettleSuccessInput, commit: boolean): SupplierPrice => {
    const unpriced: SupplierPrice = {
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

  return {
    getCustomerSnapshot,
    openStreamMetrics,
    resolveAcceptedUsage,
    estimateCustomerCostAtoms,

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

    async buildCharge({ answer, reservedToken, commit, resolveChargeIdentity }) {
      const accepted = acceptUsage(
        answer.usage,
        getUsageLimits(answer.candidate),
        answer.estimateOutput,
        answer.deliveredOutput,
      );
      const input = accepted.usage === answer.usage ? answer : { ...answer, usage: accepted.usage };
      const conflict = accepted.conflict ?? answer.usageConflict?.message;
      if (commit && conflict) reportUsageConflict(input.candidate, conflict);
      const charge = resolveChargeIdentity(input.chargeId, commit);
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
      const keepUsage =
        price.errors || supplier.errors || input.usage.cache_write_12h_tokens !== undefined;
      let pricingSnapshot: PricingSnapshotSummary | null;
      if (!price.breakdown && !keepUsage && !conflict && !accepted.reported) {
        pricingSnapshot = getBasePricingSummary(
          input.candidate,
          customerSnap,
          supplier.supplierSnap,
        );
      } else {
        const assembled = {
          ...buildPricingSnapshotSummary(customerSnap, supplier.supplierSnap, price.breakdown),
          ...price.errors,
          ...supplier.errors,
          ...(conflict ? { usage_conflict: conflict } : {}),
          ...(accepted.reported ? { reported_usage: accepted.reported } : {}),
          ...(keepUsage ? { usage: input.usage } : {}),
          ...(price.errors || supplier.errors
            ? {
                request_metrics: requestMetrics,
                input_characters: inputCharacters,
                customer_metrics: customerSnap && measuredMetrics(customerSnap, input.responseBody),
                supplier_metrics:
                  supplier.supplierSnap &&
                  measuredMetrics(supplier.supplierSnap, input.responseBody),
                baseline_metrics:
                  customerSnap?.baselineSupplier &&
                  measuredMetrics(customerSnap.baselineSupplier, input.responseBody),
              }
            : {}),
        };
        pricingSnapshot = Object.keys(assembled).length > 0 ? assembled : null;
      }
      const fxRateSnapshot = getFxRateSnapshot(customerSnap);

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
        ...cacheWriteBuckets(input.usage),
        reasoningTokens: recordedQuantity(input.usage.reasoning_tokens),
        mediaUnits: extractMediaUnits(input.usage),
        customerCurrency: apiKey.orgSettlementCurrency,
        customerCostAtoms,
        supplierCurrency: supplier.supplierCurrency,
        supplierCostAtoms: supplier.supplierCostAtoms,
        supplierCostUsdAtoms: supplier.supplierCostUsdAtoms,
        subsidyAtoms,
        fxRateSnapshot,
        pricingSnapshot,
        responseId: nullablePgText(storedResponseId ?? input.responseId, 256),
        latencyMs: Math.max(0, Math.trunc(input.latencyMs)),
        ttftMs:
          input.ttftMs !== undefined && input.ttftMs !== null
            ? Math.max(0, Math.trunc(input.ttftMs))
            : null,
        ...(input.errorCode !== undefined
          ? { errorCode: nullablePgText(input.errorCode, 128) ?? undefined }
          : {}),
      };
      return { item, price, supplier, usage: accepted.usage };
    },

    buildErrorChargeItem(input: FailureReleaseInput): SettlementItem {
      const customerSnap = input.candidate ? getCustomerSnapshot(input.candidate) : null;
      return {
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
        fxRateSnapshot: getFxRateSnapshot(customerSnap),
        pricingSnapshot: null,
        latencyMs: Math.max(0, Math.trunc(input.latencyMs)),
        errorCode: input.errorCode,
      };
    },
  };
}
