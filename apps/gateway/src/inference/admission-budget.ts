import {
  computeSpendWindowKey,
  hydrateKeySpend,
  hydrateMemberAllocation,
  hydrateOrgBalance,
  type RateLimitInfo,
  type ReserveRejectReason,
  type ReserveRequest,
} from "@gateway/billing";
import { GatewayError } from "@gateway/contracts";
import {
  minimumOutputTokens,
  type CompiledSnapshot,
  type ReservationOutputBound,
} from "@gateway/kernel";
import type { AuthenticatedApiKey } from "../auth.ts";
import {
  clampOutputForSnapshots,
  quoteMaxReservationAtoms,
  quoteReservationAtoms,
} from "../pricing.ts";
import { convertUsdAtoms } from "../overdraft.ts";
import { buildRateLimitResponseHeaders, GatewayAccessError } from "../rate-limit-headers.ts";
import type { DispatchCandidate } from "../routing.ts";
import type { GatewaySnapshot } from "../snapshot.ts";
import type { DecodedInferenceRequest, GatewayDeps } from "./types.ts";

export function mapRejectReason(
  reason: ReserveRejectReason,
  apiKey: AuthenticatedApiKey,
  deps: GatewayDeps,
  rateLimit: RateLimitInfo | undefined,
): GatewayError {
  switch (reason) {
    case "KEY_REVOKED":
      deps.apiKeyCache.invalidate(apiKey.keyHash);
      return new GatewayError(401, "invalid_api_key", "API key has been revoked");
    case "FROZEN_DEBT":
      return new GatewayError(
        402,
        "account_frozen_debt",
        "Organization wallet is frozen due to negative cash balance",
      );
    case "INSUFFICIENT_BALANCE":
      return new GatewayError(402, "insufficient_balance", "Insufficient organization balance");
    case "KEY_SPEND_LIMIT_EXCEEDED":
      return new GatewayError(402, "spend_limit_exceeded", "API key spend limit exceeded");
    case "MEMBER_ALLOCATION_EXCEEDED":
      return new GatewayError(
        402,
        "member_allocation_exceeded",
        "Member allocation exceeded or inactive",
      );
    case "ORG_CONCURRENCY_LIMIT":
    case "KEY_CONCURRENCY_LIMIT":
    case "ORG_MODEL_CONCURRENCY_LIMIT":
    case "KEY_MODEL_CONCURRENCY_LIMIT":
    case "RATE_LIMIT_RPM":
    case "RATE_LIMIT_TPM": {
      const scope =
        rateLimit?.scope ??
        (reason === "ORG_CONCURRENCY_LIMIT"
          ? "org"
          : reason === "ORG_MODEL_CONCURRENCY_LIMIT"
            ? "org_model"
            : reason === "KEY_MODEL_CONCURRENCY_LIMIT"
              ? "key_model"
              : "api_key");
      const kind =
        rateLimit?.limitKind ??
        (reason === "RATE_LIMIT_RPM" ? "rpm" : reason === "RATE_LIMIT_TPM" ? "tpm" : "concurrency");
      deps.metrics.recordRateLimitRejected(scope, kind);
      const retryAfterMs = rateLimit?.retryAfterMs ?? 1_000;
      const limitValue = rateLimit?.limitValue ?? 0;
      const message =
        reason === "ORG_CONCURRENCY_LIMIT"
          ? "Organization concurrency limit reached"
          : reason === "KEY_CONCURRENCY_LIMIT"
            ? "API key concurrency limit reached"
            : reason === "ORG_MODEL_CONCURRENCY_LIMIT"
              ? "Organization model concurrency limit reached"
              : reason === "KEY_MODEL_CONCURRENCY_LIMIT"
                ? "API key model concurrency limit reached"
                : reason === "RATE_LIMIT_RPM"
                  ? "Request rate limit (RPM) exceeded"
                  : "Token rate limit (TPM) exceeded";
      return new GatewayAccessError(429, "rate_limit_exceeded", message, {
        headers: buildRateLimitResponseHeaders(rateLimit, true),
        extra: {
          scope,
          limit_kind: kind,
          retry_after_ms: retryAfterMs,
          details: {
            limit_kind: kind,
            scope,
            limit: limitValue,
            retry_after_ms: retryAfterMs,
            ...(rateLimit?.singleRequestExceedsLimit
              ? { reason: "single_request_exceeds_tpm_limit" }
              : {}),
          },
        },
      });
    }
    case "DUPLICATE_REQUEST":
      return new GatewayError(409, "duplicate_request", "Duplicate in-flight request ID");
  }
}

export async function computeAvailableBudgetAtoms(input: {
  deps: GatewayDeps;
  apiKey: AuthenticatedApiKey;
  minBalanceAtoms: bigint;
  overdraft: ReserveRequest["overdraft"];
  nowMs: number;
}): Promise<bigint> {
  const { deps, apiKey, minBalanceAtoms, overdraft, nowMs } = input;
  let orgState = await deps.quotaGuard.inspectOrgState(apiKey.organizationId);
  if (!orgState) {
    const snap = await hydrateOrgBalance(deps.db, apiKey.organizationId, nowMs);
    await deps.quotaGuard.syncBalance(snap);
    orgState = await deps.quotaGuard.inspectOrgState(apiKey.organizationId);
  }
  if (!orgState || orgState.frozenDebt) return 0n;
  const orgAvailable = orgState.availAtoms - orgState.reservedAtoms;
  if (orgAvailable <= 0n || orgAvailable < minBalanceAtoms) return 0n;

  const gapAtoms =
    overdraft && orgState.overdraftAtoms + overdraft.gapAtoms <= overdraft.limitAtoms
      ? overdraft.gapAtoms
      : 0n;
  let budget = orgAvailable + gapAtoms;
  if (apiKey.spendLimitAtoms !== null && apiKey.spendLimitWindow) {
    const windowKey = computeSpendWindowKey(apiKey.spendLimitWindow, nowMs);
    let keyState = await deps.quotaGuard.inspectKeySpend(apiKey.id, windowKey);
    if (!keyState) {
      const snap = await hydrateKeySpend(deps.db, apiKey.id, windowKey);
      await deps.quotaGuard.hydrateKey(snap, apiKey.spendLimitWindow);
      keyState = await deps.quotaGuard.inspectKeySpend(apiKey.id, windowKey);
    }
    const keyHeadroom = keyState
      ? apiKey.spendLimitAtoms - keyState.spentAtoms - keyState.reservedAtoms
      : apiKey.spendLimitAtoms;
    if (keyHeadroom <= 0n) return 0n;
    if (keyHeadroom < budget) budget = keyHeadroom;
  }
  if (apiKey.memberUserId) {
    let memState = await deps.quotaGuard.inspectMemberAllocation(
      apiKey.organizationId,
      apiKey.memberUserId,
    );
    if (!memState) {
      const snap = await hydrateMemberAllocation(
        deps.db,
        apiKey.organizationId,
        apiKey.memberUserId,
      );
      await deps.quotaGuard.syncMemberAllocation(snap);
      memState = await deps.quotaGuard.inspectMemberAllocation(
        apiKey.organizationId,
        apiKey.memberUserId,
      );
    }
    if (
      !memState ||
      memState.revoked ||
      (memState.expiresAtMs > 0 && nowMs >= memState.expiresAtMs)
    ) {
      return 0n;
    }
    const memberHeadroom = memState.allocatedAtoms - memState.spentAtoms - memState.reservedAtoms;
    if (memberHeadroom <= 0n) return 0n;
    if (memberHeadroom < budget) budget = memberHeadroom;
  }
  return budget;
}

export function resolveOrgMaxConcurrency(
  { orgMaxConcurrency, orgHasPaid }: AuthenticatedApiKey,
  { settings }: GatewaySnapshot,
): number {
  const cap = settings.unpaidOrgMaxConcurrency;
  if (orgHasPaid || cap === 0) return orgMaxConcurrency;
  return orgMaxConcurrency > 0 ? Math.min(orgMaxConcurrency, cap) : cap;
}

export function resolveGlobalMinBalanceAtoms(
  snapshot: GatewaySnapshot,
  currency: string,
  ratedAtMs: number,
): bigint {
  if (currency === "POINTS") return snapshot.settings.globalMinBalancePointsAtoms;
  if (currency === "CNY" && snapshot.settings.globalMinBalanceCnyAtoms !== null) {
    return snapshot.settings.globalMinBalanceCnyAtoms;
  }
  const baseUsd = snapshot.settings.globalMinBalanceUsdAtoms;
  if (currency === "USD" || baseUsd <= 0n) return baseUsd;
  return (
    convertUsdAtoms(snapshot, {
      usdAtoms: baseUsd,
      currency,
      atMs: ratedAtMs,
      rounding: "ceil",
    }) ?? 0n
  );
}

export function isModelAffordableWithinBudget(input: {
  readonly modelId: string;
  readonly budgetAtoms: bigint;
  readonly outputBound: ReservationOutputBound;
  readonly decoded: DecodedInferenceRequest;
  readonly primaryCandidate: DispatchCandidate | undefined;
  readonly primaryRouteSnap: CompiledSnapshot | null;
  readonly distinctRouteCandidates: readonly DispatchCandidate[];
  readonly customerSnapshotsByCandidate: ReadonlyMap<DispatchCandidate, CompiledSnapshot | null>;
  readonly customerSnapshotsByModelId: ReadonlyMap<string, CompiledSnapshot | null>;
}): boolean {
  const {
    modelId,
    budgetAtoms,
    outputBound,
    decoded,
    primaryCandidate,
    primaryRouteSnap,
    distinctRouteCandidates,
    customerSnapshotsByCandidate,
    customerSnapshotsByModelId,
  } = input;
  if (primaryCandidate && primaryCandidate.model.id === modelId) {
    if (!primaryRouteSnap) return true;
    if (
      quoteReservationAtoms(primaryRouteSnap, decoded.reservationMeasurement, outputBound) <=
      budgetAtoms
    ) {
      return true;
    }
  }
  let sawRoute = false;
  for (const cand of distinctRouteCandidates) {
    if (cand.model.id !== modelId) continue;
    sawRoute = true;
    const snap = customerSnapshotsByCandidate.get(cand) ?? null;
    if (!snap) return true;
    if (quoteReservationAtoms(snap, decoded.reservationMeasurement, outputBound) <= budgetAtoms) {
      return true;
    }
  }
  if (sawRoute) return false;
  const fallbackSnap = customerSnapshotsByModelId.get(modelId) ?? null;
  if (!fallbackSnap) return true;
  return (
    quoteReservationAtoms(fallbackSnap, decoded.reservationMeasurement, outputBound) <= budgetAtoms
  );
}

export function computeRetryBudgetPlan(input: {
  readonly minOutputTokens: number;
  readonly decoded: DecodedInferenceRequest;
  readonly availableBudgetAtoms: bigint;
  readonly heldOutputBound: ReservationOutputBound;
  readonly allPricedSnapshots: readonly CompiledSnapshot[];
  readonly primaryRouteSnap: CompiledSnapshot | null;
}): {
  readonly retryEstAtoms: bigint | null;
  readonly retryOutputBound: ReservationOutputBound;
} {
  const {
    minOutputTokens,
    decoded,
    availableBudgetAtoms,
    heldOutputBound,
    allPricedSnapshots,
    primaryRouteSnap,
  } = input;
  const rejected = { retryEstAtoms: null, retryOutputBound: heldOutputBound };
  if (allPricedSnapshots.length === 0) return rejected;

  const measurement = decoded.reservationMeasurement;
  const clampable =
    heldOutputBound !== "ceiling" &&
    heldOutputBound > 0 &&
    minOutputTokens > 0 &&
    decoded.requiredOutputTokens <= heldOutputBound;
  const quote = (snapshots: readonly CompiledSnapshot[]) => {
    if (clampable) {
      const result = clampOutputForSnapshots({
        snapshots,
        measurement,
        requestedOutputBound: heldOutputBound,
        availableBudgetAtoms,
        minClampedOutputTokens: minOutputTokens,
        requiredOutputTokens: decoded.requiredOutputTokens,
      });
      return result.affordable
        ? { retryEstAtoms: result.maxEstAtoms, retryOutputBound: result.outputBound }
        : rejected;
    }
    const atoms = quoteMaxReservationAtoms(snapshots, measurement, heldOutputBound);
    return atoms <= availableBudgetAtoms
      ? { retryEstAtoms: atoms, retryOutputBound: heldOutputBound }
      : rejected;
  };

  const all = quote(allPricedSnapshots);
  if (all.retryEstAtoms !== null || allPricedSnapshots.length === 1) return all;

  if (primaryRouteSnap && allPricedSnapshots.includes(primaryRouteSnap)) {
    const primaryCost = quoteReservationAtoms(primaryRouteSnap, measurement, heldOutputBound);
    if (primaryCost <= availableBudgetAtoms) {
      return { retryEstAtoms: primaryCost, retryOutputBound: heldOutputBound };
    }
  }

  const probeOut = clampable
    ? minimumOutputTokens(heldOutputBound, minOutputTokens, decoded.requiredOutputTokens)
    : heldOutputBound;
  const affordable = allPricedSnapshots.filter(
    (snapshot) => quoteReservationAtoms(snapshot, measurement, probeOut) <= availableBudgetAtoms,
  );
  return affordable.length ? quote(affordable) : rejected;
}
