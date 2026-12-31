import type { Usage } from "@gateway/ai/values";
import type { TopUpHoldRejectReason, TopUpHoldResult } from "@gateway/billing";
import { assertRecordableCost, type CompiledSnapshot } from "@gateway/kernel";
import type { RequestFailure } from "../../error-response.ts";
import { quoteReservationAtoms } from "../../pricing.ts";
import type { DispatchCandidate } from "../../routing.ts";
import { BILLING_UNAVAILABLE, HOLD_EXHAUSTED } from "../failures.ts";
import type { GatewayDeps, RequestContext, SettleSuccessInput } from "../types.ts";
import { recordedQuantity, totalInput } from "../usage-bounds.ts";

const OUT_OF_FUNDS: ReadonlySet<TopUpHoldRejectReason> = new Set([
  "FROZEN_DEBT",
  "INSUFFICIENT_BALANCE",
  "KEY_SPEND_LIMIT_EXCEEDED",
  "MEMBER_ALLOCATION_EXCEEDED",
]);

export type HoldLedger = {
  readonly coveredAtoms: bigint;
  isCovered(costAtoms: bigint, answer: SettleSuccessInput, usage: Usage): boolean;
  growHold(deltaAtoms: bigint, minBalanceAtoms?: bigint): Promise<TopUpHoldResult>;
  coverCost(
    costAtoms: bigint,
    answer: SettleSuccessInput,
    usage: Usage,
    baseCostAtoms?: bigint,
  ): Promise<RequestFailure | undefined>;
  releaseUnusedInput(
    answer: SettleSuccessInput,
    usage: Usage,
    chargedAtoms: bigint,
    hasActiveSubsidy: boolean,
  ): Promise<void>;
};

export function createHoldLedger(input: {
  readonly deps: GatewayDeps;
  readonly ctx: RequestContext;
  readonly getCustomerSnapshot: (candidate: DispatchCandidate) => CompiledSnapshot | null;
  readonly estimateCustomerCostAtoms: (candidate: DispatchCandidate, usage: Usage) => bigint;
}): HoldLedger {
  const { deps, ctx, getCustomerSnapshot, estimateCustomerCostAtoms } = input;
  const { apiKey, admitted } = ctx;
  const { requestId } = ctx.decoded;
  let { holdAtoms, overdraftAtoms } = admitted.lease;
  let checkpointedAtoms = 0n;
  let authorizedAtoms = 0n;
  let authorizedReservedOutputTokens = 0;
  let pendingShrinkCeilingAtoms: bigint | undefined;
  let inputCorrected = false;

  const growHold = async (deltaAtoms: bigint, minBalanceAtoms = 0n): Promise<TopUpHoldResult> => {
    const topUp = await deps.quotaGuard.topUpHold(apiKey.organizationId, requestId, deltaAtoms, {
      minBalanceAtoms,
      spendLimitAtoms: apiKey.spendLimitAtoms,
    });
    if (topUp.status === "OK") holdAtoms = topUp.newHoldAtoms;
    return topUp;
  };

  return {
    get coveredAtoms() {
      return holdAtoms + overdraftAtoms;
    },

    isCovered(costAtoms, answer, usage) {
      const covered = holdAtoms + overdraftAtoms;
      const effectiveCovered =
        pendingShrinkCeilingAtoms !== undefined && pendingShrinkCeilingAtoms < covered
          ? pendingShrinkCeilingAtoms
          : covered;
      if (costAtoms > effectiveCovered) return false;
      const { effectiveOutputBound: limit, heldOutputBound: segment } = admitted;
      const segmented = limit !== "ceiling" && segment !== "ceiling" && segment < limit;
      let requiredAtoms = costAtoms;
      if (segmented) {
        const counted = Number(recordedQuantity(usage.output_tokens));
        const generated = Math.max(counted, Math.min(answer.reservedOutputTokens ?? 0, limit));
        if (generated > counted) {
          const generatedAtoms = estimateCustomerCostAtoms(answer.candidate, {
            ...usage,
            output_tokens: String(generated),
          });
          assertRecordableCost("CUSTOMER", generatedAtoms);
          if (generatedAtoms > effectiveCovered) return false;
          if (generatedAtoms > requiredAtoms) requiredAtoms = generatedAtoms;
        }
      }
      if (requiredAtoms > authorizedAtoms) authorizedAtoms = requiredAtoms;
      const reservedOutput = answer.reservedOutputTokens ?? 0;
      if (reservedOutput > authorizedReservedOutputTokens) {
        authorizedReservedOutputTokens = reservedOutput;
      }
      return true;
    },

    growHold,

    async coverCost(costAtoms, answer, usage, baseCostAtoms) {
      const growthAtoms = costAtoms > checkpointedAtoms ? costAtoms - checkpointedAtoms : 0n;
      checkpointedAtoms = costAtoms;
      const deficit = costAtoms - holdAtoms - overdraftAtoms;
      const { effectiveOutputBound: limit, heldOutputBound: segment } = admitted;
      const segmented = limit !== "ceiling" && segment !== "ceiling" && segment < limit;
      if (!segmented) {
        if (limit === 0 && deficit <= 0n) return;
        if (deficit + growthAtoms <= 0n) return;
        if (limit !== 0 && growthAtoms > 0n) {
          const topUp = await growHold(deficit + growthAtoms);
          if (topUp.status === "OK") return;
          if (!OUT_OF_FUNDS.has(topUp.reason)) return BILLING_UNAVAILABLE;
        }
        if (deficit <= 0n) return;
        const topUp = await growHold(deficit);
        if (topUp.status === "OK") return;
        return OUT_OF_FUNDS.has(topUp.reason) ? HOLD_EXHAUSTED : BILLING_UNAVAILABLE;
      }

      const counted = Number(recordedQuantity(usage.output_tokens));
      const generated = Math.max(counted, Math.min(answer.reservedOutputTokens ?? 0, limit));
      const priced = (output: number) =>
        estimateCustomerCostAtoms(answer.candidate, { ...usage, output_tokens: String(output) });
      let resolvedBase = baseCostAtoms;
      const deltaAt = (output: number): bigint => {
        if (output === counted) return 0n;
        resolvedBase ??= priced(counted);
        return priced(output) - resolvedBase;
      };
      const generatedDelta =
        baseCostAtoms === undefined
          ? ((resolvedBase = priced(counted)),
            generated === counted ? 0n : priced(generated) - resolvedBase)
          : deltaAt(generated);
      const minimum = deficit + (generatedDelta > 0n ? generatedDelta : 0n);
      if (minimum + growthAtoms <= 0n) return;

      for (const tokens of [segment, segment / 2, segment / 4]) {
        const probeTokens = Math.max(generated, Math.min(limit, generated + Math.ceil(tokens)));
        const aheadAtoms = deltaAt(probeTokens);
        if (deficit + aheadAtoms <= minimum || deficit + aheadAtoms <= 0n) continue;
        const topUp = await growHold(deficit + aheadAtoms);
        if (topUp.status === "OK") return;
        if (!OUT_OF_FUNDS.has(topUp.reason)) return BILLING_UNAVAILABLE;
      }
      if (minimum <= 0n) return;
      const topUp = await growHold(minimum);
      if (topUp.status === "OK") return;
      return OUT_OF_FUNDS.has(topUp.reason) ? HOLD_EXHAUSTED : BILLING_UNAVAILABLE;
    },

    async releaseUnusedInput(
      { candidate, measuredInput, usage: reported, reservedOutputTokens = 0 },
      usage,
      chargedAtoms,
      hasActiveSubsidy,
    ) {
      const { heldOutputBound, reservationMeasurement } = admitted;
      if (
        inputCorrected ||
        !measuredInput ||
        usage !== reported ||
        hasActiveSubsidy ||
        heldOutputBound === "ceiling" ||
        Math.max(reservedOutputTokens, authorizedReservedOutputTokens) > heldOutputBound ||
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
      const neededAtoms = estimateCustomerCostAtoms(candidate, inputUsage) + outputAtoms;
      let targetAtoms = neededAtoms > chargedAtoms ? neededAtoms : chargedAtoms;
      if (authorizedAtoms > targetAtoms) targetAtoms = authorizedAtoms;
      if (targetAtoms >= holdAtoms + overdraftAtoms) return;
      pendingShrinkCeilingAtoms = targetAtoms;
      try {
        const held = await deps.quotaGuard.shrinkHold(
          apiKey.organizationId,
          requestId,
          targetAtoms,
        );
        if (held) ({ holdAtoms, overdraftAtoms } = held);
      } finally {
        pendingShrinkCeilingAtoms = undefined;
      }
    },
  };
}
