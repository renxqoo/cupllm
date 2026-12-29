import type { CacheWriteScope, Usage } from "@gateway/ai/values";
import { gcdBigInt } from "../money.ts";
import { MAX_ATOMS } from "./rational.ts";
import type { ReservationOutputBound } from "../reservation.ts";
import type { CompiledSnapshot } from "./compile-snapshot.ts";
import {
  clampFastLinearAtoms,
  DIM_CACHED,
  DIM_CW_1H,
  DIM_CW_5M,
  DIM_CW_AGG,
  DIM_IN,
  DIM_OUT,
  DIM_REQ,
  getFastLinearPlan,
  parseNonNegIntFast,
  TEXT_INPUT_MASK,
  type FastLinearPlan,
  type FastLinearRates,
  type FastLinearTier,
} from "./fast-linear-plan.ts";
import type {
  CostBreakdown,
  SnapshotReservationMeasurement,
  SnapshotReservationQuote,
} from "./types.ts";

export { getFastLinearPlan, type FastLinearPlan } from "./fast-linear-plan.ts";

type FastLinearEvalOptions = {
  readonly forcedCliffTierIndex?: number | null | undefined;
  readonly skipRequiredTokenCheck?: boolean | undefined;
  readonly requireRatedDimensions?: boolean | undefined;
};

type PreparedFastUsage = {
  readonly tier: FastLinearTier;
  readonly matchedCliffIndex: number | null;
  readonly inQty: bigint;
  readonly outQty: bigint;
  readonly reasonQty: bigint;
  readonly cachedQty: bigint;
  readonly cwAggQty: bigint;
  readonly cw5mQty: bigint;
  readonly cw1hQty: bigint;
  readonly reqQty: bigint;
};

function sumLinearNumerator(prepared: PreparedFastUsage, rates: FastLinearRates): bigint {
  const { tier } = prepared;
  let num = 0n;
  if (prepared.inQty > 0n && rates.input > 0n) num += prepared.inQty * rates.input;
  if (prepared.outQty > 0n) {
    if (tier.hasReasoningRate && prepared.reasonQty > 0n) {
      if (rates.reasoning > 0n) num += prepared.reasonQty * rates.reasoning;
      const nonReason = prepared.outQty - prepared.reasonQty;
      if (nonReason > 0n && rates.output > 0n) num += nonReason * rates.output;
    } else if (rates.output > 0n) {
      num += prepared.outQty * rates.output;
    }
  }
  if (tier.hasCachedInput && prepared.cachedQty > 0n && rates.cachedInput > 0n) {
    num += prepared.cachedQty * rates.cachedInput;
  }
  if (tier.hasCacheWriteAgg && prepared.cwAggQty > 0n && rates.cacheWriteAgg > 0n) {
    num += prepared.cwAggQty * rates.cacheWriteAgg;
  }
  if (tier.hasCacheWrite5m && prepared.cw5mQty > 0n && rates.cacheWrite5m > 0n) {
    num += prepared.cw5mQty * rates.cacheWrite5m;
  }
  if (tier.hasCacheWrite1h && prepared.cw1hQty > 0n && rates.cacheWrite1h > 0n) {
    num += prepared.cw1hQty * rates.cacheWrite1h;
  }
  if (tier.hasRequests && prepared.reqQty > 0n && rates.requests > 0n) {
    num += prepared.reqQty * rates.requests;
  }
  return num;
}

function prepareFastUsage(
  plan: FastLinearPlan,
  usage: Usage,
  normalizedMode: boolean,
  skipRequiredTokenCheck: boolean,
  requireRatedDimensions: boolean,
  forcedCliffTierIndex: number | null | undefined,
): PreparedFastUsage | null {
  let inQty: bigint | null = null;
  let outQty: bigint | null = null;
  let reasonQty: bigint | null = null;
  let cachedQty: bigint | null = null;
  let cwAggQty: bigint | null = null;
  let cw5mQty: bigint | null = null;
  let cw1hQty: bigint | null = null;
  let reqQty: bigint | null = null;

  for (const key in usage) {
    if (!Object.hasOwn(usage, key)) continue;
    const raw = usage[key as keyof Usage];
    if (typeof raw !== "string") return null;
    const qty = parseNonNegIntFast(raw);
    if (qty === null) return null;
    if (key === "input_tokens") inQty = qty;
    else if (key === "output_tokens") outQty = qty;
    else if (key === "reasoning_tokens") reasonQty = qty;
    else if (key === "cached_input_tokens") cachedQty = qty;
    else if (key === "cache_write_tokens") cwAggQty = qty;
    else if (key === "cache_write_5m_tokens") cw5mQty = qty;
    else if (key === "cache_write_1h_tokens") cw1hQty = qty;
    else if (key === "requests") reqQty = qty;
    else return null;
  }

  if (reasonQty !== null && outQty !== null && reasonQty > outQty) return null;
  if (cwAggQty !== null) {
    if (cw5mQty !== null && cw1hQty !== null) {
      if (cw5mQty + cw1hQty !== cwAggQty) return null;
    } else if (cw5mQty !== null) {
      if (cw5mQty > cwAggQty) return null;
    } else if (cw1hQty !== null && cw1hQty > cwAggQty) {
      return null;
    }
  }

  let effCwAgg = cwAggQty;
  let effCw5m = cw5mQty;
  let effCw1h = cw1hQty;
  let effReason = reasonQty;
  if (normalizedMode) {
    if (plan.hasSplitCacheWrites && !plan.hasAggregateCacheWrite) {
      if (effCwAgg !== null && (effCw5m === null || effCw1h === null)) {
        const rem = effCwAgg - (effCw5m ?? effCw1h ?? 0n);
        if (rem >= 0n) {
          const orig5m = effCw5m;
          effCw5m = orig5m ?? rem;
          effCw1h = effCw1h ?? (orig5m === null ? 0n : rem);
        }
      }
    } else if (!plan.hasSplitCacheWrites && plan.hasAggregateCacheWrite) {
      if (effCwAgg === null && (effCw5m !== null || effCw1h !== null)) {
        effCwAgg = (effCw5m ?? 0n) + (effCw1h ?? 0n);
      }
    }
    if (outQty !== null && effReason === null) effReason = 0n;
  }

  let tierIdx = 0;
  let matchedCliffIndex: number | null = null;
  if (forcedCliffTierIndex !== undefined) {
    if (forcedCliffTierIndex === null) {
      if (plan.hasCliff) return null;
    } else {
      if (!plan.hasCliff || forcedCliffTierIndex < 0 || forcedCliffTierIndex >= plan.tiers.length) {
        return null;
      }
      tierIdx = forcedCliffTierIndex;
      matchedCliffIndex = forcedCliffTierIndex;
    }
  } else if (plan.hasCliff) {
    const mask = plan.cliffDriverMask;
    if (plan.cliffHasTtlCw && !plan.cliffHasAggCw) {
      if ((mask & DIM_CW_5M) !== 0 && effCw5m === null) {
        if (effCwAgg === 0n) effCw5m = 0n;
        else if (effCwAgg !== null && effCw1h !== null) effCw5m = effCwAgg - effCw1h;
        else return null;
      }
      if ((mask & DIM_CW_1H) !== 0 && effCw1h === null) {
        if (effCwAgg === 0n) effCw1h = 0n;
        else if (effCwAgg !== null && effCw5m !== null) effCw1h = effCwAgg - effCw5m;
        else return null;
      }
    }
    if ((mask & DIM_IN) !== 0 && inQty === null) return null;
    if ((mask & DIM_OUT) !== 0 && outQty === null) return null;
    if ((mask & DIM_REQ) !== 0 && reqQty === null) return null;
    if ((mask & DIM_CW_AGG) !== 0 && effCwAgg === null && (effCw5m !== null) !== (effCw1h !== null))
      return null;

    let driverSum = 0n;
    const aggCw = plan.cliffHasAggCw
      ? (effCwAgg ?? (effCw5m !== null && effCw1h !== null ? effCw5m + effCw1h : null))
      : null;
    if ((mask & DIM_IN) !== 0 && inQty !== null) driverSum += inQty;
    if ((mask & DIM_OUT) !== 0 && outQty !== null) driverSum += outQty;
    if ((mask & DIM_CACHED) !== 0 && cachedQty !== null) driverSum += cachedQty;
    if ((mask & DIM_REQ) !== 0 && reqQty !== null) driverSum += reqQty;
    if (aggCw !== null) {
      driverSum += aggCw;
    } else {
      if ((mask & DIM_CW_5M) !== 0 && effCw5m !== null) driverSum += effCw5m;
      if ((mask & DIM_CW_1H) !== 0 && effCw1h !== null) driverSum += effCw1h;
    }
    for (let i = 0; i < plan.tiers.length; i++) {
      if (driverSum >= plan.tiers[i]!.minDriver) tierIdx = i;
      else break;
    }
    matchedCliffIndex = tierIdx;
  }

  const tier = plan.tiers[tierIdx]!;
  if (!skipRequiredTokenCheck) {
    if (tier.requiresInput && inQty === null) return null;
    if (tier.requiresOutput && outQty === null) return null;
    if (effCwAgg !== 0n && (effCwAgg !== null || effCw5m !== null || effCw1h !== null)) {
      const needsTotal = tier.requiresCacheWriteAgg && effCwAgg === null;
      if (
        (needsTotal && (effCw5m === null || effCw1h === null)) ||
        (tier.requiresCacheWrite5m && effCw5m === null) ||
        (tier.requiresCacheWrite1h && effCw1h === null)
      ) {
        return null;
      }
      if (needsTotal && effCw5m !== null && effCw1h !== null) effCwAgg = effCw5m + effCw1h;
    }
    if (requireRatedDimensions) {
      if (
        tier.requiresReasoningEvidence &&
        outQty !== 0n &&
        (outQty === null || effReason === null)
      ) {
        return null;
      }
      if (tier.requiresRequests && reqQty === null) return null;
    }
  }

  let unpricedCache = 0n;
  if (forcedCliffTierIndex === undefined && inQty !== null && tier.hasInput) {
    if (!tier.hasCachedInput && cachedQty !== null) unpricedCache += cachedQty;
    if (!tier.hasCacheWriteAgg) {
      const ambiguous =
        (tier.hasCacheWrite5m && effCw5m === null) || (tier.hasCacheWrite1h && effCw1h === null);
      if (!ambiguous) {
        const totalCw = effCwAgg !== null ? effCwAgg : (effCw5m ?? 0n) + (effCw1h ?? 0n);
        unpricedCache +=
          totalCw -
          (tier.hasCacheWrite5m ? (effCw5m ?? 0n) : 0n) -
          (tier.hasCacheWrite1h ? (effCw1h ?? 0n) : 0n);
      }
    }
  }

  return {
    tier,
    matchedCliffIndex,
    inQty: (inQty ?? 0n) + unpricedCache,
    outQty: outQty ?? 0n,
    reasonQty: effReason ?? 0n,
    cachedQty: cachedQty ?? 0n,
    cwAggQty: effCwAgg ?? 0n,
    cw5mQty: effCw5m ?? 0n,
    cw1hQty: effCw1h ?? 0n,
    reqQty: reqQty ?? 0n,
  };
}

export function tryEvaluateFastLinearAtoms(
  compiled: CompiledSnapshot,
  usage: Usage,
): bigint | null {
  const plan = getFastLinearPlan(compiled);
  if (!plan) return null;
  const prepared = prepareFastUsage(plan, usage, true, false, false, undefined);
  if (!prepared) return null;
  const num = sumLinearNumerator(prepared, prepared.tier.eff);
  return clampFastLinearAtoms(num, prepared.tier.eff.commonDen, plan);
}

export function tryEvaluateFastLinearBreakdown(
  compiled: CompiledSnapshot,
  rawUsage: Usage,
  options?: FastLinearEvalOptions,
): CostBreakdown | null {
  const plan = getFastLinearPlan(compiled);
  if (!plan) return null;
  const prepared = prepareFastUsage(
    plan,
    rawUsage,
    false,
    options?.skipRequiredTokenCheck === true,
    options?.requireRatedDimensions === true,
    options?.forcedCliffTierIndex,
  );
  if (!prepared) return null;
  const rawRates = prepared.tier.raw;
  const rawNum = sumLinearNumerator(prepared, rawRates);

  let preNumStr: string;
  let preDenStr: string;
  if (rawNum === 0n) {
    preNumStr = "0";
    preDenStr = "1";
  } else if (rawRates.commonDen === 1n) {
    preNumStr = rawNum.toString();
    preDenStr = "1";
  } else {
    const g = gcdBigInt(rawNum, rawRates.commonDen);
    preNumStr = (rawNum / g).toString();
    preDenStr = (rawRates.commonDen / g).toString();
  }

  const finalNum = plan.isUnitMultiplier ? rawNum : rawNum * plan.combinedNum;
  const finalDen = plan.isUnitMultiplier
    ? rawRates.commonDen
    : rawRates.commonDen * plan.combinedDen;
  const rawAtoms = finalNum === 0n ? 0n : (finalNum + finalDen - 1n) / finalDen;
  if (rawAtoms > MAX_ATOMS) throw new RangeError("Cost exceeds NUMERIC(38,0)");
  let totalAtoms = rawAtoms;
  let clampedBy: "MIN_CHARGE" | "MAX_CHARGE" | null = null;
  if (plan.minChargeAtoms !== null && totalAtoms < plan.minChargeAtoms) {
    totalAtoms = plan.minChargeAtoms;
    clampedBy = "MIN_CHARGE";
  }
  if (plan.maxChargeAtoms !== null && totalAtoms > plan.maxChargeAtoms) {
    totalAtoms = plan.maxChargeAtoms;
    clampedBy = "MAX_CHARGE";
  }

  return {
    currency: compiled.snapshot.currency,
    rate_card_id: compiled.snapshot.rate_card_id,
    matched_cliff_tier_index: prepared.matchedCliffIndex,
    components: [],
    pre_modifier_numerator: preNumStr,
    pre_modifier_denominator: preDenStr,
    combined_multiplier: compiled.snapshot.combined_multiplier,
    raw_atoms: rawAtoms,
    clamped_by: clampedBy,
    total_atoms: totalAtoms,
  };
}

type FastReservationResult = {
  readonly plan: FastLinearPlan;
  readonly bestAtoms: bigint;
  readonly bestTierIndex: number;
  readonly estInRaw: number;
  readonly totalOut: bigint;
  readonly scope: CacheWriteScope;
};

function computeFastLinearReservation(
  compiled: CompiledSnapshot,
  measurement: SnapshotReservationMeasurement,
  outputBound: ReservationOutputBound,
): FastReservationResult | null {
  const plan = getFastLinearPlan(compiled);
  if (!plan || !plan.hasAnyTextInput) return null;
  if (
    measurement.images !== undefined ||
    measurement.pages !== undefined ||
    measurement.searchUnits !== undefined ||
    measurement.maxToolCalls !== undefined ||
    measurement.maxTotalToolCalls !== undefined ||
    measurement.durationMs !== undefined ||
    measurement.durationSeconds !== undefined
  ) {
    return null;
  }
  const estInRaw = measurement.estimatedInputTokens;
  if (estInRaw === undefined || !Number.isSafeInteger(estInRaw) || estInRaw <= 0) return null;
  if (outputBound === "ceiling" || !Number.isSafeInteger(outputBound) || outputBound < 0)
    return null;
  const candidates = measurement.candidates ?? 1;
  if (
    !Number.isSafeInteger(candidates) ||
    candidates < 1 ||
    !Number.isSafeInteger(outputBound * candidates)
  ) {
    return null;
  }
  if (
    measurement.visibleInputTokens !== undefined &&
    (plan.hasInput || (plan.cliffDriverMask & DIM_IN) !== 0) &&
    plan.inputCeiling !== null &&
    (!Number.isSafeInteger(measurement.visibleInputTokens) ||
      measurement.visibleInputTokens < 0 ||
      BigInt(measurement.visibleInputTokens) > plan.inputCeiling)
  ) {
    return null;
  }
  const estIn = BigInt(estInRaw);
  if (estIn > plan.minTextInputCeiling) return null;
  if (plan.usesOutput) {
    if (plan.outputCeiling !== null && BigInt(outputBound) > plan.outputCeiling) return null;
    if (plan.outputCeiling === null && plan.hasOutput) return null;
  }
  const totalOut = plan.usesOutput ? BigInt(outputBound) * BigInt(candidates) : 0n;
  const scope: CacheWriteScope = measurement.cacheWrites ?? "any";

  let maxReachableIdx = 0;
  if (plan.hasCliff) {
    const tiers = plan.tiers;
    let globalMaxDriver = 0n;
    if (plan.cliffHasUnboundedNonTextDriver) {
      globalMaxDriver = tiers[tiers.length - 1]!.minDriver;
    } else {
      const mask = plan.cliffDriverMask;
      if ((mask & TEXT_INPUT_MASK) !== 0) globalMaxDriver += estIn;
      if ((mask & DIM_OUT) !== 0) globalMaxDriver += totalOut;
      if ((mask & DIM_REQ) !== 0) {
        globalMaxDriver += plan.hasRequests ? 1n : (plan.requestsCeiling ?? 0n);
      }
    }
    for (let i = 0; i < tiers.length; i++) {
      if (globalMaxDriver >= tiers[i]!.minDriver) maxReachableIdx = i;
      else break;
    }
  }

  let bestAtoms = -1n;
  let bestTierIndex = 0;
  for (let t = 0; t <= maxReachableIdx; t++) {
    const tier = plan.tiers[t]!;
    const num =
      estIn * tier.maxTextInputRates[scope] +
      (totalOut > 0n ? totalOut * tier.maxOutRate : 0n) +
      tier.fixedRequestCost;
    const atoms = clampFastLinearAtoms(num, tier.eff.commonDen, plan);
    if (atoms > bestAtoms) {
      bestAtoms = atoms;
      bestTierIndex = t;
    }
  }
  return {
    plan,
    bestAtoms: bestAtoms < 0n ? 0n : bestAtoms,
    bestTierIndex,
    estInRaw,
    totalOut,
    scope,
  };
}

export function tryQuoteFastLinearReservationAtoms(
  compiled: CompiledSnapshot,
  measurement: SnapshotReservationMeasurement,
  outputBound: ReservationOutputBound,
): bigint | null {
  const res = computeFastLinearReservation(compiled, measurement, outputBound);
  return res ? res.bestAtoms : null;
}

export function tryQuoteFastLinearReservation(
  compiled: CompiledSnapshot,
  measurement: SnapshotReservationMeasurement,
  outputBound: ReservationOutputBound,
): SnapshotReservationQuote | null {
  const res = computeFastLinearReservation(compiled, measurement, outputBound);
  if (!res) return null;
  const { plan, bestAtoms, bestTierIndex, estInRaw, totalOut, scope } = res;
  const tier = plan.tiers[bestTierIndex]!;
  const bestDim = tier.maxTextInputDims[scope];
  const worstCase: Usage = { [bestDim]: String(estInRaw) };
  if (
    plan.hasBothTtl &&
    (bestDim === "cache_write_5m_tokens" || bestDim === "cache_write_1h_tokens")
  ) {
    const other =
      bestDim === "cache_write_5m_tokens" ? "cache_write_1h_tokens" : "cache_write_5m_tokens";
    worstCase[other] = "0";
  }
  if (plan.hasInput && bestDim !== "input_tokens") {
    worstCase.input_tokens = "0";
  }
  if (plan.usesOutput) {
    worstCase.output_tokens = totalOut.toString();
    if (tier.worstCaseAllReasoning && totalOut > 0n) {
      worstCase.reasoning_tokens = worstCase.output_tokens;
    }
  }
  if (plan.hasRequests) {
    worstCase.requests = "1";
  }
  return {
    currency: compiled.snapshot.currency,
    rate_card_id: compiled.snapshot.rate_card_id,
    amount_atoms: bestAtoms.toString(),
    matched_cliff_tier_index: plan.hasCliff ? bestTierIndex : null,
    worst_case_usage: worstCase,
    text_input_source: measurement.tokenizerBoundApplied ? "tokenizer" : "wire",
  };
}
