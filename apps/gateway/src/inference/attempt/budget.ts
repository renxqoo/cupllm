import { ModelError } from "@gateway/ai/values";
import { QuotaUnavailableError } from "@gateway/billing";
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
}): Promise<SubsidyReservationToken | null> {
  const { deps, ctx, accounting, primaryCandidate, candidate } = input;
  const coveredAtoms = accounting.coveredAtoms;
  const candSnap = accounting.getCustomerSnapshot(candidate);
  if (!candSnap) return null;
  const candEst = quoteReservationAtoms(
    candSnap,
    ctx.admitted.reservationMeasurement,
    ctx.admitted.heldOutputBound,
  );
  if (candEst <= coveredAtoms) return null;

  const delta = candEst - coveredAtoms;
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
          ctx.admitted.reservationMeasurement,
          ctx.admitted.heldOutputBound,
        )
      : ctx.admitted.maxEstAtoms;
    const estDiff = candEst > primaryEst ? candEst - primaryEst : 0n;
    if (estDiff > 0n) {
      subsidyToken = await deps.subsidyTracker.tryReserve(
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
  if (uncoveredDelta <= 0n) return subsidyToken;

  let topUp;
  try {
    topUp = await accounting.growHold(uncoveredDelta, ctx.admitted.minBalanceAtoms);
  } catch (error) {
    if (subsidyToken) await deps.subsidyTracker.release(subsidyToken);
    throw error;
  }
  if (topUp.status !== "OK") {
    if (subsidyToken) await deps.subsidyTracker.release(subsidyToken);
    throw mapTopUpRejectError(topUp.reason);
  }
  return subsidyToken;
}

export function createAttemptBudget(
  deps: GatewayDeps,
  ctx: RequestContext,
  accounting: RequestAccounting,
  primaryCandidate: DispatchCandidate | undefined,
) {
  let rejection: GatewayError | undefined;
  return {
    get rejection() {
      return rejection;
    },
    async reserve(candidate: DispatchCandidate): Promise<boolean> {
      if (!primaryCandidate) return true;
      accounting.releaseSubsidyReservation();
      try {
        const subsidyToken = await prepareFallbackAttempt({
          deps,
          ctx,
          accounting,
          primaryCandidate,
          candidate,
        });
        accounting.setSubsidyReservation(subsidyToken);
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
          errorCode:
            error instanceof ModelError
              ? error.code
              : error instanceof QuotaUnavailableError
                ? "quota_unavailable"
                : "insufficient_balance",
        });
        throw error;
      }
    },
  };
}
