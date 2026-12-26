import { ModelError } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import { quoteReservationAtoms } from "../../pricing.ts";
import type { DispatchCandidate } from "../../routing.ts";
import { resolveActiveFallbackSubsidy, type SubsidyReservationToken } from "../../subsidy.ts";
import type { RequestAccounting } from "../accounting.ts";
import type { GatewayDeps, RequestContext } from "../types.ts";
import { recordAttempt } from "./outcome.ts";

function mapTopUpRejectError(reason: string): GatewayError {
  switch (reason) {
    case "FROZEN_DEBT":
      return new GatewayError(
        402,
        "account_frozen_debt",
        "Organization wallet is frozen due to negative cash balance",
      );
    case "KEY_SPEND_LIMIT_EXCEEDED":
      return new GatewayError(402, "spend_limit_exceeded", "API key spend limit exceeded");
    case "MEMBER_ALLOCATION_EXCEEDED":
    case "MEMBER_UNHYDRATED":
      return new GatewayError(
        402,
        "member_allocation_exceeded",
        "Member allocation exceeded or inactive",
      );
    default:
      return new GatewayError(
        402,
        "insufficient_balance",
        "Insufficient organization balance for unsubsidized fallback",
      );
  }
}

async function prepareFallbackAttempt(input: {
  deps: GatewayDeps;
  ctx: RequestContext;
  accounting: RequestAccounting;
  primaryCandidate: DispatchCandidate;
  candidate: DispatchCandidate;
  currentHoldAtoms: bigint;
}): Promise<{ newHoldAtoms: bigint; subsidyToken: SubsidyReservationToken | null }> {
  const { deps, ctx, accounting, primaryCandidate, candidate, currentHoldAtoms } = input;
  const candSnap = accounting.getCustomerSnapshot(candidate);
  if (!candSnap) return { newHoldAtoms: currentHoldAtoms, subsidyToken: null };
  const candEst = quoteReservationAtoms(
    candSnap,
    ctx.decoded.reservationMeasurement,
    ctx.admitted.effectiveOutputBound,
  );
  if (candEst <= currentHoldAtoms) {
    return { newHoldAtoms: currentHoldAtoms, subsidyToken: null };
  }

  const delta = candEst - currentHoldAtoms;
  const activeSubsidy = resolveActiveFallbackSubsidy(
    primaryCandidate.route,
    candidate.route,
    ctx.apiKey.organizationId,
  );
  let subsidyToken: SubsidyReservationToken | null = null;
  let subsidyCovered = 0n;
  if (activeSubsidy) {
    const primarySnap = accounting.getCustomerSnapshot(primaryCandidate);
    const primaryEst = primarySnap
      ? quoteReservationAtoms(
          primarySnap,
          ctx.decoded.reservationMeasurement,
          ctx.admitted.effectiveOutputBound,
        )
      : ctx.admitted.maxEstAtoms;
    const estDiff = candEst > primaryEst ? candEst - primaryEst : 0n;
    if (estDiff > 0n) {
      subsidyToken = deps.subsidyTracker.tryReserve(
        activeSubsidy.budgetKey,
        estDiff,
        activeSubsidy.policy,
        deps.nowMs(),
      );
      if (subsidyToken) {
        subsidyCovered = subsidyToken.amountAtoms;
      }
    }
  }

  const uncoveredDelta = delta > subsidyCovered ? delta - subsidyCovered : 0n;
  if (uncoveredDelta <= 0n) {
    return { newHoldAtoms: currentHoldAtoms, subsidyToken };
  }

  let topUp;
  try {
    topUp = await deps.quotaGuard.topUpHold(
      ctx.apiKey.organizationId,
      ctx.requestId,
      uncoveredDelta,
      {
        minBalanceAtoms: ctx.admitted.minBalanceAtoms ?? 0n,
        spendLimitAtoms: ctx.apiKey.spendLimitAtoms,
      },
    );
  } catch (error) {
    if (subsidyToken) deps.subsidyTracker.release(subsidyToken);
    throw error;
  }
  if (topUp.status !== "OK") {
    if (subsidyToken) deps.subsidyTracker.release(subsidyToken);
    throw mapTopUpRejectError(topUp.reason);
  }
  return { newHoldAtoms: topUp.newHoldAtoms, subsidyToken };
}

export function createAttemptBudget(
  deps: GatewayDeps,
  ctx: RequestContext,
  accounting: RequestAccounting,
  primaryCandidate: DispatchCandidate | undefined,
) {
  let currentHoldAtoms = ctx.admitted.lease.holdAtoms;
  let rejection: GatewayError | undefined;
  return {
    get rejection() {
      return rejection;
    },
    async reserve(candidate: DispatchCandidate): Promise<boolean> {
      if (!primaryCandidate) return true;
      accounting.releaseSubsidyReservation();
      try {
        const preparedFallback = await prepareFallbackAttempt({
          deps,
          ctx,
          accounting,
          primaryCandidate,
          candidate,
          currentHoldAtoms,
        });
        currentHoldAtoms = preparedFallback.newHoldAtoms;
        accounting.setSubsidyReservation(preparedFallback.subsidyToken);
        rejection = undefined;
        return true;
      } catch (error) {
        if (error instanceof GatewayError && error.status === 402) {
          recordAttempt(ctx, candidate, {
            status: error.status,
            latencyMs: 0,
            retryKind: "insufficient_balance",
            errorCode: error.code,
          });
          rejection = error;
          return false;
        }
        await accounting.releaseOnFailure({
          candidate,
          latencyMs: performance.now() - ctx.decoded.startedAtMs,
          errorCode: error instanceof ModelError ? error.code : "insufficient_balance",
        });
        throw error;
      }
    },
  };
}
