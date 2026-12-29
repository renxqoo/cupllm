import { admitWithHydration } from "@gateway/billing";
import { GatewayError } from "@gateway/contracts";
import type { ReservationOutputBound } from "@gateway/kernel";
import type { AuthenticatedApiKey } from "../auth.ts";
import { resolveOverdraftLimitAtoms } from "../overdraft.ts";
import { quoteMaxReservationAtoms } from "../pricing.ts";
import { getPlanResolutionCache } from "../pricing-cache.ts";
import { resolveEffectiveRateLimits } from "../rate-limit-headers.ts";
import type { DispatchCandidate } from "../routing.ts";
import type { CatalogModel, GatewaySnapshot } from "../snapshot.ts";
import {
  computeAvailableBudgetAtoms,
  computeRetryBudgetPlan,
  isModelAffordableWithinBudget,
  mapRejectReason,
  resolveGlobalMinBalanceAtoms,
} from "./admission-budget.ts";
import {
  buildReserveRequest,
  collectEffectiveCandidateSnapshots,
  computeOverdraftRequest,
  resolveAdmissionSnapshots,
} from "./admission-plan.ts";
import { registerSharedHoldRenewal } from "./hold-renewer.ts";
import { firstHeldOutput, reservationMeasurementFor } from "./reservation.ts";
import { readSessionInput } from "./session-input.ts";
import type { AdmittedRequest, DecodedInferenceRequest, GatewayDeps } from "./types.ts";

export type AdmittedDispatch = AdmittedRequest & {
  readonly candidates: readonly DispatchCandidate[];
  readonly primaryCandidate: DispatchCandidate | undefined;
};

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
  if (!(await deps.settlementBatcher.databaseReady())) {
    throw new GatewayError(
      503,
      "database_unavailable",
      "Billing database is temporarily unavailable",
    );
  }
  const admittedAtMs = deps.nowMs();
  const planCache = getPlanResolutionCache(snapshot.pricingPlan);
  const admittedAtIso =
    !planCache.hasTimeWindows && planCache.exactTransitionsMs.length === 0
      ? ""
      : new Date(admittedAtMs).toISOString();

  const {
    requestedModels,
    customerSnapshotsByModelId,
    customerSnapshotsByCandidate,
    distinctRouteCandidates,
    candidates,
    primaryCandidate,
  } = resolveAdmissionSnapshots({
    apiKey,
    snapshot,
    planCache,
    model,
    candidateModels: input.candidateModels,
    candidates: input.candidates,
    primaryCandidate: input.primaryCandidate,
    decoded,
    admittedAtMs,
    admittedAtIso,
  });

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

  const allPricedSnapshots = await collectEffectiveCandidateSnapshots({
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
  });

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
    moderationBuffered: deps.moderationWebhook !== null,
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

  const overdraftFor = (estAtoms: bigint) =>
    computeOverdraftRequest({
      session,
      overdraftLimitAtoms,
      allPricedSnapshots,
      decoded,
      heldOutputBound,
      estAtoms,
    });

  const reserveRequest = (estAtoms: bigint, outBound: ReservationOutputBound) =>
    buildReserveRequest({
      deps,
      apiKey,
      snapshot,
      model,
      decoded,
      effectiveLimits,
      minBalanceAtoms,
      estAtoms,
      outBound,
      overdraft: overdraftFor(estAtoms),
    });

  const canClampOutput =
    allPricedSnapshots.length > 0 && heldOutputBound !== "ceiling" && heldOutputBound > 0;

  let result = await admitWithHydration(
    deps.db,
    deps.quotaGuard,
    reserveRequest(maxEstAtoms, effectiveOutputBound),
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
        reserveRequest(maxEstAtoms, effectiveOutputBound),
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
