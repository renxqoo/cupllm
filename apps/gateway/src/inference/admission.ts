import { channelRegion } from "../routing-policy.ts";
import { admitWithHydration, type ReserveRequest } from "@gateway/billing";
import { GatewayError } from "@gateway/contracts";
import {
  pricesServiceCall,
  type CompiledSnapshot,
  type ReservationOutputBound,
} from "@gateway/kernel";
import type { AuthenticatedApiKey } from "../auth.ts";
import {
  quoteMaxReservationAtoms,
  quoteReservationAtoms,
  resolveCustomerPricingSnapshot,
} from "../pricing.ts";
import { resolveOverdraftLimitAtoms } from "../overdraft.ts";
import { accountPricingKey, getPlanResolutionCache } from "../pricing-cache.ts";
import { resolveEffectiveRateLimits } from "../rate-limit-headers.ts";
import type { DispatchCandidate } from "../routing.ts";
import type { CatalogModel, GatewaySnapshot } from "../snapshot.ts";
import { resolveActiveFallbackSubsidy } from "../subsidy.ts";
import {
  computeAvailableBudgetAtoms,
  computeRetryBudgetPlan,
  isModelAffordableWithinBudget,
  mapRejectReason,
  resolveGlobalMinBalanceAtoms,
  resolveOrgMaxConcurrency,
} from "./admission-budget.ts";
import { expectedCacheSavingAtoms } from "./cache-expectation.ts";
import { registerSharedHoldRenewal } from "./hold-renewer.ts";
import { firstHeldOutput, reservationMeasurementFor } from "./reservation.ts";
import { readSessionInput } from "./session-input.ts";
import { type AdmittedRequest, type DecodedInferenceRequest, type GatewayDeps } from "./types.ts";

export type AdmittedDispatch = AdmittedRequest & {
  readonly candidates: readonly DispatchCandidate[];
  readonly primaryCandidate: DispatchCandidate | undefined;
};

function isBillable(decoded: DecodedInferenceRequest, publicId: string, price: CompiledSnapshot) {
  return !decoded.service || pricesServiceCall(price.card.raw, publicId);
}

export async function admitInferenceRequest(input: {
  deps: GatewayDeps;
  apiKey: AuthenticatedApiKey;
  snapshot: GatewaySnapshot;
  model: CatalogModel;
  candidateModels?: readonly CatalogModel[] | undefined;
  candidates?: readonly DispatchCandidate[] | undefined;
  primaryCandidate?: DispatchCandidate | undefined;
  decoded: DecodedInferenceRequest;
}): Promise<AdmittedDispatch> {
  const { deps, apiKey, snapshot, model } = input;
  let { decoded } = input;
  if (!(await deps.settlementBatcher.databaseReady()))
    throw new GatewayError(
      503,
      "database_unavailable",
      "Billing database is temporarily unavailable",
    );
  const admittedAtMs = deps.nowMs();
  const planCache = getPlanResolutionCache(snapshot.pricingPlan);
  const admittedAtIso =
    !planCache.hasTimeWindows && planCache.exactTransitionsMs.length === 0
      ? ""
      : new Date(admittedAtMs).toISOString();

  const requestedModels: CatalogModel[] = [];
  const seenModelIds = new Set<string>();
  for (const m of input.candidateModels && input.candidateModels.length > 0
    ? input.candidateModels
    : [model]) {
    if (seenModelIds.has(m.id)) continue;
    seenModelIds.add(m.id);
    requestedModels.push(m);
  }

  const executionMode = decoded.operation === "batches" ? "BATCH" : "SYNC";
  const customerSnapshotsByModelId = new Map<string, CompiledSnapshot | null>();
  for (const m of requestedModels) {
    customerSnapshotsByModelId.set(
      m.id,
      resolveCustomerPricingSnapshot({
        plan: snapshot.pricingPlan,
        modelPublicId: m.publicId,
        operation: decoded.operation,
        currency: apiKey.orgSettlementCurrency,
        ratedAtIso: admittedAtIso,
        ratedAtMs: admittedAtMs,
        organizationId: apiKey.organizationId,
        customerGroupId: apiKey.customerGroupId,
        executionMode,
        serviceTier: decoded.serviceTier,
        attrs: decoded.pricingAttrs,
      }),
    );
  }

  const customerSnapshotsByCandidate = new Map<DispatchCandidate, CompiledSnapshot | null>();
  const routeSnapshots = new Map<string, CompiledSnapshot | null>();
  const distinctRouteCandidates: DispatchCandidate[] = [];
  const planHasRouteSpecificTargets =
    planCache.targetedChannelIds.size > 0 ||
    planCache.hasRegionModifiers ||
    planCache.targetedUpstreamAccountIds.size > 0;
  const resolveCandidateSnapshot = (cand: DispatchCandidate): CompiledSnapshot | null =>
    resolveCustomerPricingSnapshot({
      plan: snapshot.pricingPlan,
      modelPublicId: cand.model.publicId,
      operation: decoded.operation,
      currency: apiKey.orgSettlementCurrency,
      ratedAtIso: admittedAtIso,
      ratedAtMs: admittedAtMs,
      organizationId: apiKey.organizationId,
      customerGroupId: apiKey.customerGroupId,
      channelId: cand.route.channelId,
      executionMode,
      serviceTier: decoded.serviceTier,
      region: channelRegion(cand.route.channel),
      upstreamAccountId: cand.channelKey.id,
      attrs: decoded.pricingAttrs,
    });
  const registerPrice = (cand: DispatchCandidate, dispatchable: boolean) => {
    const key = `${cand.model.id}:${cand.route.channelId}:${accountPricingKey(planCache, cand.channelKey.id)}`;
    const unseen = !routeSnapshots.has(key);
    if (unseen) {
      const price =
        planHasRouteSpecificTargets || !customerSnapshotsByModelId.has(cand.model.id)
          ? resolveCandidateSnapshot(cand)
          : (customerSnapshotsByModelId.get(cand.model.id) ?? null);
      routeSnapshots.set(key, price);
    }
    const price = routeSnapshots.get(key) ?? null;
    if (
      decoded.operation !== "files" &&
      (!price || !isBillable(decoded, cand.model.publicId, price))
    )
      return false;
    customerSnapshotsByCandidate.set(cand, price);
    if (unseen && dispatchable) distinctRouteCandidates.push(cand);
    return true;
  };
  const candidates = (input.candidates ?? []).filter((cand) => registerPrice(cand, true));
  const primaryCandidate =
    input.primaryCandidate &&
    (customerSnapshotsByCandidate.has(input.primaryCandidate) ||
      registerPrice(input.primaryCandidate, false))
      ? input.primaryCandidate
      : candidates[0];
  if (input.candidates?.length && candidates.length === 0)
    throw decoded.service
      ? new GatewayError(422, "service_not_priced", "This service endpoint has no price")
      : new GatewayError(
          422,
          "model_not_priced",
          `Model ${model.publicId} has no price for ${decoded.operation}`,
        );
  const session = await readSessionInput({
    deps,
    apiKey,
    decoded,
    candidates,
    primary: primaryCandidate,
    settings: snapshot.settings,
  });
  decoded = {
    ...decoded,
    reservationMeasurement: reservationMeasurementFor(decoded, candidates, {
      inputSafetyBps: snapshot.settings.reservationInputSafetyBps,
      strictInput: snapshot.settings.unpaidOrgStrictInput && !apiKey.orgHasPaid,
      ...(session?.enforced
        ? { sessionInputTokens: session.expectedInputTokens ?? undefined }
        : {}),
    }),
  };
  const pricedModelIds = new Set(candidates.map((cand) => cand.model.id));
  const distinctModels = input.candidates?.length
    ? requestedModels.filter((m) => pricedModelIds.has(m.id))
    : requestedModels;
  const primaryRouteSnap = primaryCandidate
    ? (customerSnapshotsByCandidate.get(primaryCandidate) ?? null)
    : (customerSnapshotsByModelId.get(model.id) ?? null);

  const effectiveCandidateSnapshots: CompiledSnapshot[] = [];
  if (distinctRouteCandidates.length === 1 && distinctRouteCandidates[0] === primaryCandidate) {
    const only = distinctRouteCandidates[0]!;
    const onlySnap = customerSnapshotsByCandidate.get(only) ?? null;
    if (onlySnap) effectiveCandidateSnapshots.push(onlySnap);
  } else if (distinctRouteCandidates.length > 1) {
    const primaryEstAtRequested = primaryRouteSnap
      ? quoteReservationAtoms(
          primaryRouteSnap,
          decoded.reservationMeasurement,
          decoded.requestedOutputBound,
        )
      : 0n;
    for (let idx = 0; idx < distinctRouteCandidates.length; idx++) {
      const cand = distinctRouteCandidates[idx]!;
      const snap = customerSnapshotsByCandidate.get(cand) ?? null;
      if (!snap) continue;
      if (primaryCandidate && primaryRouteSnap && cand.route.id !== primaryCandidate.route.id) {
        const sub = resolveActiveFallbackSubsidy(
          primaryCandidate.route,
          cand.route,
          apiKey.organizationId,
        );
        if (sub) {
          const candEst = quoteReservationAtoms(
            snap,
            decoded.reservationMeasurement,
            decoded.requestedOutputBound,
          );
          const diff = candEst > primaryEstAtRequested ? candEst - primaryEstAtRequested : 0n;
          if (
            diff > 0n &&
            (await deps.subsidyTracker.canAbsorb(sub.policy, sub.budgetKey, diff, admittedAtMs))
          ) {
            effectiveCandidateSnapshots.push(primaryRouteSnap);
            continue;
          }
        }
      }
      effectiveCandidateSnapshots.push(snap);
    }
  } else {
    for (const m of distinctModels) {
      const snap = customerSnapshotsByModelId.get(m.id) ?? null;
      if (snap) effectiveCandidateSnapshots.push(snap);
    }
  }
  const allPricedSnapshots = effectiveCandidateSnapshots;

  const globalMin = resolveGlobalMinBalanceAtoms(
    snapshot,
    apiKey.orgSettlementCurrency,
    admittedAtMs,
  );
  const minBalanceAtoms =
    apiKey.orgMinBalanceAtoms > globalMin ? apiKey.orgMinBalanceAtoms : globalMin;

  let effectiveOutputBound = decoded.requestedOutputBound;
  let heldOutputBound = firstHeldOutput({
    decoded,
    candidates,
    prices: allPricedSnapshots,
    segmentTokens: snapshot.settings.reservationOutputSegmentTokens,
  });
  let maxEstAtoms = quoteMaxReservationAtoms(
    allPricedSnapshots,
    decoded.reservationMeasurement,
    heldOutputBound,
  );
  let admittedModels: readonly CatalogModel[] = distinctModels;

  const effectiveLimits = resolveEffectiveRateLimits(apiKey, model, snapshot);

  const overdraftLimitAtoms = session?.cacheEnforced
    ? resolveOverdraftLimitAtoms(apiKey, snapshot, admittedAtMs)
    : 0n;
  const overdraftFor = (estAtoms: bigint) => {
    if (!session || overdraftLimitAtoms === 0n) return undefined;
    const savingAtoms = expectedCacheSavingAtoms({
      prices: allPricedSnapshots,
      measurement: decoded.reservationMeasurement,
      outputBound: heldOutputBound,
      cachedTokens: session.expectedCacheTokens,
    });
    return {
      gapAtoms: savingAtoms < estAtoms ? savingAtoms : estAtoms,
      limitAtoms: overdraftLimitAtoms,
    };
  };

  const buildReserveReq = (estAtoms: bigint, outBound: ReservationOutputBound): ReserveRequest => ({
    organizationId: apiKey.organizationId,
    requestId: decoded.requestId,
    apiKeyId: apiKey.id,
    keyHash: apiKey.keyHash,
    gwId: deps.config.instanceId,
    maxEstAtoms: estAtoms,
    overdraft: overdraftFor(estAtoms),
    minBalanceAtoms,
    ttlMs: deps.config.holdTtlMs,
    orgMaxConcurrency: resolveOrgMaxConcurrency(apiKey, snapshot),
    keyMaxConcurrency: apiKey.maxConcurrency,
    rpmLimit: apiKey.rpmLimit,
    tpmLimit: apiKey.tpmLimit,
    estTokens: BigInt(
      decoded.estimatedInputTokens + (outBound === "ceiling" ? 0 : outBound * decoded.candidates),
    ),
    spendLimitAtoms: apiKey.spendLimitAtoms,
    spendLimitWindow: apiKey.spendLimitWindow,
    memberUserId: apiKey.memberUserId,
    modelId: model.id,
    orgRpmLimit: effectiveLimits.orgRpmLimit > 0 ? effectiveLimits.orgRpmLimit : null,
    orgTpmLimit: effectiveLimits.orgTpmLimit > 0n ? effectiveLimits.orgTpmLimit : null,
    orgModelMaxConcurrency:
      effectiveLimits.orgModelMaxConcurrency > 0 ? effectiveLimits.orgModelMaxConcurrency : null,
    orgModelRpmLimit:
      effectiveLimits.orgModelRpmLimit > 0 ? effectiveLimits.orgModelRpmLimit : null,
    orgModelTpmLimit:
      effectiveLimits.orgModelTpmLimit > 0n ? effectiveLimits.orgModelTpmLimit : null,
    keyModelMaxConcurrency:
      effectiveLimits.keyModelMaxConcurrency > 0 ? effectiveLimits.keyModelMaxConcurrency : null,
    keyModelRpmLimit:
      effectiveLimits.keyModelRpmLimit > 0 ? effectiveLimits.keyModelRpmLimit : null,
    keyModelTpmLimit:
      effectiveLimits.keyModelTpmLimit > 0n ? effectiveLimits.keyModelTpmLimit : null,
  });

  const canClampOutput =
    allPricedSnapshots.length > 0 && heldOutputBound !== "ceiling" && heldOutputBound > 0;

  let result = await admitWithHydration(
    deps.db,
    deps.quotaGuard,
    buildReserveReq(maxEstAtoms, effectiveOutputBound),
  );
  if (result.configEpoch > snapshot.configEpoch) {
    deps.snapshotStore.notifyEpoch(result.configEpoch);
  }

  if (
    result.status === "REJECT" &&
    (result.reason === "INSUFFICIENT_BALANCE" ||
      result.reason === "KEY_SPEND_LIMIT_EXCEEDED" ||
      result.reason === "MEMBER_ALLOCATION_EXCEEDED") &&
    (canClampOutput || distinctModels.length > 1 || distinctRouteCandidates.length > 1)
  ) {
    const availableBudgetAtoms = await computeAvailableBudgetAtoms({
      deps,
      apiKey,
      minBalanceAtoms,
      overdraft: overdraftFor(maxEstAtoms),
      nowMs: result.nowMs,
    });
    const plan = computeRetryBudgetPlan({
      minOutputTokens: snapshot.settings.reservationMinOutputTokens,
      decoded,
      availableBudgetAtoms,
      heldOutputBound,
      allPricedSnapshots,
      distinctModels,
      distinctRouteCandidates,
      primaryCandidate,
      primaryRouteSnap,
      customerSnapshotsByCandidate,
      customerSnapshotsByModelId,
    });

    if (plan.retryEstAtoms !== null) {
      if (plan.retryOutputBound !== heldOutputBound) effectiveOutputBound = plan.retryOutputBound;
      heldOutputBound = plan.retryOutputBound;
      maxEstAtoms = plan.retryEstAtoms;
      admittedModels = plan.retryModels.filter((m) =>
        isModelAffordableWithinBudget({
          modelId: m.id,
          budgetAtoms: maxEstAtoms,
          outputBound: heldOutputBound,
          decoded,
          primaryCandidate,
          primaryRouteSnap,
          distinctRouteCandidates,
          customerSnapshotsByCandidate,
          customerSnapshotsByModelId,
        }),
      );
      result = await admitWithHydration(
        deps.db,
        deps.quotaGuard,
        buildReserveReq(maxEstAtoms, effectiveOutputBound),
      );
      if (result.configEpoch > snapshot.configEpoch) {
        deps.snapshotStore.notifyEpoch(result.configEpoch);
      }
    }
  }

  if (result.status === "REJECT") {
    throw mapRejectReason(result.reason, apiKey, deps, result.rateLimit);
  }
  if (result.status !== "OK") {
    throw new GatewayError(503, "quota_unavailable", "Quota admission could not be completed");
  }

  const admittedModelIds = new Set<string>();
  if (admittedModels.length === 1 && distinctModels.length === 1) {
    admittedModelIds.add(admittedModels[0]!.id);
  } else {
    for (const m of admittedModels) {
      if (
        isModelAffordableWithinBudget({
          modelId: m.id,
          budgetAtoms: maxEstAtoms,
          outputBound: heldOutputBound,
          decoded,
          primaryCandidate,
          primaryRouteSnap,
          distinctRouteCandidates,
          customerSnapshotsByCandidate,
          customerSnapshotsByModelId,
        })
      ) {
        admittedModelIds.add(m.id);
      }
    }
  }

  const stopRenew = registerSharedHoldRenewal(
    deps.quotaGuard,
    apiKey.organizationId,
    decoded.requestId,
    deps.config.holdTtlMs,
    deps.config.holdRenewIntervalMs,
  );

  return {
    lease: result.lease,
    admittedAtMs,
    admittedAtIso,
    effectiveOutputBound,
    heldOutputBound,
    maxEstAtoms,
    reservationMeasurement: decoded.reservationMeasurement,
    minBalanceAtoms,
    session,
    customerSnapshotsByModelId,
    customerSnapshotsByCandidate,
    admittedModelIds,
    candidates,
    primaryCandidate,
    ...(result.rateLimit ? { rateLimit: result.rateLimit } : {}),
    stopRenew,
  };
}
