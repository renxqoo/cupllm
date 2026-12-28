import type { ReserveRequest } from "@gateway/billing";
import { GatewayError } from "@gateway/contracts";
import {
  pricesServiceCall,
  type CompiledSnapshot,
  type ReservationOutputBound,
} from "@gateway/kernel";
import type { AuthenticatedApiKey } from "../auth.ts";
import { quoteReservationAtoms, resolveCustomerPricingSnapshot } from "../pricing.ts";
import { accountPricingKey, type PlanResolutionCache } from "../pricing-cache.ts";
import type { EffectiveRateLimits } from "../rate-limit-headers.ts";
import type { DispatchCandidate } from "../routing.ts";
import { channelRegion } from "../routing-policy.ts";
import type { CatalogModel, GatewaySnapshot } from "../snapshot.ts";
import { resolveActiveFallbackSubsidy } from "../subsidy.ts";
import { resolveOrgMaxConcurrency } from "./admission-budget.ts";
import { expectedCacheSavingAtoms } from "./cache-expectation.ts";
import type { DecodedInferenceRequest, GatewayDeps, SessionInput } from "./types.ts";

function isBillable(decoded: DecodedInferenceRequest, publicId: string, price: CompiledSnapshot) {
  return !decoded.service || pricesServiceCall(price.card.raw, publicId);
}

export type ResolvedAdmissionSnapshots = {
  readonly requestedModels: CatalogModel[];
  readonly customerSnapshotsByModelId: Map<string, CompiledSnapshot | null>;
  readonly customerSnapshotsByCandidate: Map<DispatchCandidate, CompiledSnapshot | null>;
  readonly distinctRouteCandidates: DispatchCandidate[];
  readonly candidates: DispatchCandidate[];
  readonly primaryCandidate: DispatchCandidate | undefined;
};

export function resolveAdmissionSnapshots(input: {
  readonly apiKey: AuthenticatedApiKey;
  readonly snapshot: GatewaySnapshot;
  readonly planCache: PlanResolutionCache;
  readonly model: CatalogModel;
  readonly candidateModels?: readonly CatalogModel[] | undefined;
  readonly candidates?: readonly DispatchCandidate[] | undefined;
  readonly primaryCandidate?: DispatchCandidate | undefined;
  readonly decoded: DecodedInferenceRequest;
  readonly admittedAtMs: number;
  readonly admittedAtIso: string;
}): ResolvedAdmissionSnapshots {
  const { apiKey, snapshot, planCache, model, decoded, admittedAtMs, admittedAtIso } = input;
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

  const registerPrice = (cand: DispatchCandidate, dispatchable: boolean): boolean => {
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
    ) {
      return false;
    }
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

  if (input.candidates?.length && candidates.length === 0) {
    throw decoded.service
      ? new GatewayError(422, "service_not_priced", "This service endpoint has no price")
      : new GatewayError(
          422,
          "model_not_priced",
          `Model ${model.publicId} has no price for ${decoded.operation}`,
        );
  }

  return {
    requestedModels,
    customerSnapshotsByModelId,
    customerSnapshotsByCandidate,
    distinctRouteCandidates,
    candidates,
    primaryCandidate,
  };
}

export async function collectEffectiveCandidateSnapshots(input: {
  readonly deps: GatewayDeps;
  readonly apiKey: AuthenticatedApiKey;
  readonly decoded: DecodedInferenceRequest;
  readonly admittedAtMs: number;
  readonly distinctModels: readonly CatalogModel[];
  readonly distinctRouteCandidates: readonly DispatchCandidate[];
  readonly primaryCandidate: DispatchCandidate | undefined;
  readonly primaryRouteSnap: CompiledSnapshot | null;
  readonly customerSnapshotsByCandidate: ReadonlyMap<DispatchCandidate, CompiledSnapshot | null>;
  readonly customerSnapshotsByModelId: ReadonlyMap<string, CompiledSnapshot | null>;
}): Promise<CompiledSnapshot[]> {
  const {
    deps,
    apiKey,
    decoded,
    admittedAtMs,
    distinctModels,
    distinctRouteCandidates,
    primaryCandidate,
    primaryRouteSnap,
    customerSnapshotsByCandidate,
    customerSnapshotsByModelId,
  } = input;

  const effective: CompiledSnapshot[] = [];
  if (distinctRouteCandidates.length === 1 && distinctRouteCandidates[0] === primaryCandidate) {
    const onlySnap = customerSnapshotsByCandidate.get(distinctRouteCandidates[0]!) ?? null;
    if (onlySnap) effective.push(onlySnap);
    return effective;
  }

  if (distinctRouteCandidates.length > 1) {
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
            effective.push(primaryRouteSnap);
            continue;
          }
        }
      }
      effective.push(snap);
    }
    return effective;
  }

  for (const m of distinctModels) {
    const snap = customerSnapshotsByModelId.get(m.id) ?? null;
    if (snap) effective.push(snap);
  }
  return effective;
}

export function computeOverdraftRequest(input: {
  readonly session: SessionInput | null;
  readonly overdraftLimitAtoms: bigint;
  readonly allPricedSnapshots: readonly CompiledSnapshot[];
  readonly decoded: DecodedInferenceRequest;
  readonly heldOutputBound: ReservationOutputBound;
  readonly estAtoms: bigint;
}): ReserveRequest["overdraft"] {
  const { session, overdraftLimitAtoms, allPricedSnapshots, decoded, heldOutputBound, estAtoms } =
    input;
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
}

export function buildReserveRequest(input: {
  readonly deps: GatewayDeps;
  readonly apiKey: AuthenticatedApiKey;
  readonly snapshot: GatewaySnapshot;
  readonly model: CatalogModel;
  readonly decoded: DecodedInferenceRequest;
  readonly effectiveLimits: EffectiveRateLimits;
  readonly minBalanceAtoms: bigint;
  readonly estAtoms: bigint;
  readonly outBound: ReservationOutputBound;
  readonly overdraft: ReserveRequest["overdraft"];
}): ReserveRequest {
  const {
    deps,
    apiKey,
    snapshot,
    model,
    decoded,
    effectiveLimits,
    minBalanceAtoms,
    estAtoms,
    outBound,
    overdraft,
  } = input;
  return {
    organizationId: apiKey.organizationId,
    requestId: decoded.requestId,
    apiKeyId: apiKey.id,
    keyHash: apiKey.keyHash,
    gwId: deps.config.instanceId,
    maxEstAtoms: estAtoms,
    overdraft,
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
  };
}
