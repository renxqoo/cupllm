import type { CacheWriteScope, Dimension } from "@gateway/ai/values";
import { gcdBigInt } from "../money.ts";
import type { CompiledSnapshot } from "./compile-snapshot.ts";
import { MAX_ATOMS, multiplyRational } from "./rational.ts";
import { reservableInputDimensions, TEXT_INPUT_DIMENSIONS } from "./text-dimensions.ts";
import type { ExactRational } from "./types.ts";

export const DIM_IN = 1;
export const DIM_OUT = 2;
export const DIM_CACHED = 4;
export const DIM_CW_AGG = 8;
export const DIM_CW_5M = 16;
export const DIM_CW_1H = 32;
export const DIM_REQ = 64;
const TEXT_INPUT_MASK = DIM_IN | DIM_CACHED | DIM_CW_AGG | DIM_CW_5M | DIM_CW_1H;

function dimBit(dim: Dimension): number {
  switch (dim) {
    case "input_tokens":
      return DIM_IN;
    case "output_tokens":
      return DIM_OUT;
    case "cached_input_tokens":
      return DIM_CACHED;
    case "cache_write_tokens":
      return DIM_CW_AGG;
    case "cache_write_5m_tokens":
      return DIM_CW_5M;
    case "cache_write_1h_tokens":
      return DIM_CW_1H;
    case "requests":
      return DIM_REQ;
    default:
      return 0;
  }
}

export type FastLinearRates = {
  readonly commonDen: bigint;
  readonly input: bigint;
  readonly output: bigint;
  readonly reasoning: bigint;
  readonly cachedInput: bigint;
  readonly cacheWriteAgg: bigint;
  readonly cacheWrite5m: bigint;
  readonly cacheWrite1h: bigint;
  readonly requests: bigint;
};

export type FastLinearTier = {
  readonly minDriver: bigint;
  readonly raw: FastLinearRates;
  readonly eff: FastLinearRates;
  readonly hasInput: boolean;
  readonly hasOutput: boolean;
  readonly hasReasoningRate: boolean;
  readonly hasCachedInput: boolean;
  readonly hasCacheWriteAgg: boolean;
  readonly hasCacheWrite5m: boolean;
  readonly hasCacheWrite1h: boolean;
  readonly hasRequests: boolean;
  readonly requiresInput: boolean;
  readonly requiresOutput: boolean;
  readonly requiresReasoningEvidence: boolean;
  readonly requiresCacheWriteAgg: boolean;
  readonly requiresCacheWrite5m: boolean;
  readonly requiresCacheWrite1h: boolean;
  readonly requiresRequests: boolean;
  readonly maxTextInputRates: Readonly<Record<CacheWriteScope, bigint>>;
  readonly maxTextInputDims: Readonly<Record<CacheWriteScope, Dimension>>;
  readonly maxOutRate: bigint;
  readonly worstCaseAllReasoning: boolean;
  readonly fixedRequestCost: bigint;
};

export type FastLinearPlan = {
  readonly hasCliff: boolean;
  readonly cliffDriverMask: number;
  readonly hasTextDriver: Readonly<Record<CacheWriteScope, boolean>>;
  readonly cliffHasAggCw: boolean;
  readonly cliffHasTtlCw: boolean;
  readonly cliffHasUnboundedNonTextDriver: boolean;
  readonly tiers: readonly FastLinearTier[];
  readonly combinedNum: bigint;
  readonly combinedDen: bigint;
  readonly isUnitMultiplier: boolean;
  readonly hasInput: boolean;
  readonly hasOutput: boolean;
  readonly usesOutput: boolean;
  readonly hasRequests: boolean;
  readonly hasSplitCacheWrites: boolean;
  readonly hasBothTtl: boolean;
  readonly hasAggregateCacheWrite: boolean;
  readonly hasAnyTextInput: boolean;
  readonly minTextInputCeiling: bigint;
  readonly inputCeiling: bigint | null;
  readonly outputCeiling: bigint | null;
  readonly requestsCeiling: bigint | null;
  readonly minChargeAtoms: bigint | null;
  readonly maxChargeAtoms: bigint | null;
};

const fastLinearPlanCache = new WeakMap<CompiledSnapshot, FastLinearPlan | null>();

function bigintLcm(a: bigint, b: bigint): bigint {
  return (a / gcdBigInt(a, b)) * b;
}

export function parseNonNegIntFast(raw: string): bigint | null {
  const len = raw.length;
  if (len === 0 || len > 38) return null;
  const c0 = raw.charCodeAt(0);
  if (c0 === 48) return len === 1 ? 0n : null;
  if (c0 < 49 || c0 > 57) return null;
  for (let i = 1; i < len; i++) {
    const c = raw.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  return BigInt(raw);
}

export function clampFastLinearAtoms(num: bigint, den: bigint, plan: FastLinearPlan): bigint {
  let atoms = num === 0n ? 0n : (num + den - 1n) / den;
  if (atoms > MAX_ATOMS) throw new RangeError("Cost exceeds NUMERIC(38,0)");
  if (plan.minChargeAtoms !== null && atoms < plan.minChargeAtoms) atoms = plan.minChargeAtoms;
  if (plan.maxChargeAtoms !== null && atoms > plan.maxChargeAtoms) atoms = plan.maxChargeAtoms;
  return atoms;
}

function scaleRate(rate: ExactRational | null | undefined, commonDen: bigint): bigint {
  return rate ? rate.numerator * (commonDen / rate.denominator) : 0n;
}

function buildScaledRates(
  commonDen: bigint,
  lookup: (dim: Dimension) => ExactRational | undefined,
  reasoningRate: ExactRational | null,
): FastLinearRates {
  return {
    commonDen,
    input: scaleRate(lookup("input_tokens"), commonDen),
    output: scaleRate(lookup("output_tokens"), commonDen),
    reasoning: scaleRate(reasoningRate, commonDen),
    cachedInput: scaleRate(lookup("cached_input_tokens"), commonDen),
    cacheWriteAgg: scaleRate(lookup("cache_write_tokens"), commonDen),
    cacheWrite5m: scaleRate(lookup("cache_write_5m_tokens"), commonDen),
    cacheWrite1h: scaleRate(lookup("cache_write_1h_tokens"), commonDen),
    requests: scaleRate(lookup("requests"), commonDen),
  };
}

function compileFastLinearTier(
  minDriver: bigint,
  activeRates: Partial<Record<Dimension, ExactRational>>,
  activeReasoningRate: ExactRational | null,
  activeDimensions: readonly Dimension[],
  combinedMultiplier: ExactRational,
  planHasRequests: boolean,
): FastLinearTier | null {
  let rawCommonDen = 1n;
  let effCommonDen = 1n;
  const effByDim = new Map<Dimension, ExactRational>();
  for (let i = 0; i < activeDimensions.length; i++) {
    const dim = activeDimensions[i]!;
    const rawRate = activeRates[dim];
    if (!rawRate) continue;
    if (rawRate.numerator < 0n || rawRate.denominator <= 0n) return null;
    rawCommonDen = bigintLcm(rawCommonDen, rawRate.denominator);
    const eff = multiplyRational(rawRate, combinedMultiplier);
    if (eff.numerator < 0n || eff.denominator <= 0n) return null;
    effByDim.set(dim, eff);
    effCommonDen = bigintLcm(effCommonDen, eff.denominator);
  }
  let effReasoning: ExactRational | null = null;
  if (activeReasoningRate !== null) {
    if (activeReasoningRate.numerator < 0n || activeReasoningRate.denominator <= 0n) return null;
    rawCommonDen = bigintLcm(rawCommonDen, activeReasoningRate.denominator);
    effReasoning = multiplyRational(activeReasoningRate, combinedMultiplier);
    if (effReasoning.numerator < 0n || effReasoning.denominator <= 0n) return null;
    effCommonDen = bigintLcm(effCommonDen, effReasoning.denominator);
  }

  const raw = buildScaledRates(rawCommonDen, (dim) => activeRates[dim], activeReasoningRate);
  const eff = buildScaledRates(effCommonDen, (dim) => effByDim.get(dim), effReasoning);
  const hasReasoningRate = activeReasoningRate !== null;

  const bestTextInput = (scope: CacheWriteScope): { rate: bigint; dim: Dimension } => {
    const dims = reservableInputDimensions(activeDimensions, scope);
    let bestDim: Dimension = dims[0] ?? "input_tokens";
    let bestRate = -1n;
    for (let i = 0; i < dims.length; i++) {
      const d = dims[i]!;
      const r = scaleRate(effByDim.get(d), effCommonDen);
      if (r > bestRate) {
        bestRate = r;
        bestDim = d;
      }
    }
    return { rate: bestRate < 0n ? 0n : bestRate, dim: bestDim };
  };

  const bestNone = bestTextInput("none");
  const best5m = bestTextInput("5m");
  const bestAny = bestTextInput("any");
  const worstCaseAllReasoning = hasReasoningRate && eff.reasoning > eff.output;

  return {
    minDriver,
    raw,
    eff,
    hasInput: activeRates.input_tokens !== undefined,
    hasOutput: activeRates.output_tokens !== undefined,
    hasReasoningRate,
    hasCachedInput: activeRates.cached_input_tokens !== undefined,
    hasCacheWriteAgg: activeRates.cache_write_tokens !== undefined,
    hasCacheWrite5m: activeRates.cache_write_5m_tokens !== undefined,
    hasCacheWrite1h: activeRates.cache_write_1h_tokens !== undefined,
    hasRequests: activeRates.requests !== undefined,
    requiresInput: raw.input > 0n,
    requiresOutput: raw.output > 0n || (hasReasoningRate && raw.reasoning > 0n),
    requiresReasoningEvidence: hasReasoningRate && (raw.reasoning > 0n || raw.output > 0n),
    requiresCacheWriteAgg: raw.cacheWriteAgg > 0n,
    requiresCacheWrite5m: raw.cacheWrite5m > 0n,
    requiresCacheWrite1h: raw.cacheWrite1h > 0n,
    requiresRequests: raw.requests > 0n,
    maxTextInputRates: { none: bestNone.rate, "5m": best5m.rate, any: bestAny.rate },
    maxTextInputDims: { none: bestNone.dim, "5m": best5m.dim, any: bestAny.dim },
    maxOutRate: worstCaseAllReasoning ? eff.reasoning : eff.output,
    worstCaseAllReasoning,
    fixedRequestCost: planHasRequests ? eff.requests : 0n,
  };
}

export function getFastLinearPlan(compiled: CompiledSnapshot): FastLinearPlan | null {
  const cached = fastLinearPlanCache.get(compiled);
  if (cached !== undefined) return cached;
  const { snapshot, card } = compiled;
  if (
    snapshot.basis !== "PROVIDER_USAGE" ||
    card.formula !== null ||
    card.raw.media_pricing === "partitioned" ||
    Object.keys(card.progressive).length > 0 ||
    Object.keys(card.quantizers).length > 0 ||
    card.activeDimensions.length === 0
  ) {
    fastLinearPlanCache.set(compiled, null);
    return null;
  }

  let activeMask = 0;
  for (let i = 0; i < card.activeDimensions.length; i++) {
    const dim = card.activeDimensions[i]!;
    const bit = dimBit(dim);
    const ceilRaw = bit !== 0 ? card.raw.ceilings[dim] : undefined;
    const ceilVal = ceilRaw !== undefined ? parseNonNegIntFast(ceilRaw) : null;
    if (bit === 0 || ceilVal === null || (dim === "requests" && ceilVal < 1n)) {
      fastLinearPlanCache.set(compiled, null);
      return null;
    }
    activeMask |= bit;
  }

  let cliffDriverMask = 0;
  let cliffHasUnboundedNonTextDriver = false;
  if (card.cliff !== null) {
    if (card.cliff.tiers.length === 0) {
      fastLinearPlanCache.set(compiled, null);
      return null;
    }
    for (let i = 0; i < card.cliff.driver.length; i++) {
      const dim = card.cliff.driver[i]!;
      const bit = dimBit(dim);
      if (bit === 0 || (cliffDriverMask & bit) !== 0) {
        fastLinearPlanCache.set(compiled, null);
        return null;
      }
      cliffDriverMask |= bit;
      if (
        (bit & TEXT_INPUT_MASK) === 0 &&
        bit !== DIM_OUT &&
        card.raw.ceilings[dim] === undefined
      ) {
        cliffHasUnboundedNonTextDriver = true;
      }
    }
  }

  const hasRequests = (activeMask & DIM_REQ) !== 0;
  const tiers: FastLinearTier[] = [];
  if (card.cliff === null) {
    const tier = compileFastLinearTier(
      0n,
      card.rates,
      card.reasoningRate,
      card.activeDimensions,
      compiled.combinedMultiplier,
      hasRequests,
    );
    if (!tier) {
      fastLinearPlanCache.set(compiled, null);
      return null;
    }
    tiers.push(tier);
  } else {
    for (let i = 0; i < card.cliff.tiers.length; i++) {
      const ct = card.cliff.tiers[i]!;
      const tier = compileFastLinearTier(
        ct.minDriver,
        { ...card.rates, ...ct.rates },
        ct.reasoningRate ?? card.reasoningRate,
        card.activeDimensions,
        compiled.combinedMultiplier,
        hasRequests,
      );
      if (!tier) {
        fastLinearPlanCache.set(compiled, null);
        return null;
      }
      tiers.push(tier);
    }
  }

  let hasAnyTextInput = false;
  let minTextInputCeiling = -1n;
  for (let i = 0; i < TEXT_INPUT_DIMENSIONS.length; i++) {
    const dim = TEXT_INPUT_DIMENSIONS[i]!;
    if ((activeMask & dimBit(dim)) === 0) continue;
    hasAnyTextInput = true;
    const ceiling = BigInt(card.raw.ceilings[dim]!);
    if (minTextInputCeiling < 0n || ceiling < minTextInputCeiling) minTextInputCeiling = ceiling;
  }

  const ceilingOf = (dim: Dimension): bigint | null =>
    card.raw.ceilings[dim] !== undefined ? parseNonNegIntFast(card.raw.ceilings[dim]!) : null;
  const hasOutput = (activeMask & DIM_OUT) !== 0;
  const hasTextDriver = (scope: CacheWriteScope) =>
    card.cliff !== null && reservableInputDimensions(card.cliff.driver, scope).length > 0;
  const plan: FastLinearPlan = {
    hasCliff: card.cliff !== null,
    cliffDriverMask,
    hasTextDriver: {
      none: hasTextDriver("none"),
      "5m": hasTextDriver("5m"),
      any: hasTextDriver("any"),
    },
    cliffHasAggCw: card.cliff?.hasAggregateCacheWrite ?? false,
    cliffHasTtlCw: card.cliff?.hasTtlCacheWrite ?? false,
    cliffHasUnboundedNonTextDriver,
    tiers,
    combinedNum: compiled.combinedMultiplier.numerator,
    combinedDen: compiled.combinedMultiplier.denominator,
    isUnitMultiplier:
      compiled.combinedMultiplier.numerator === 1n &&
      compiled.combinedMultiplier.denominator === 1n,
    hasInput: (activeMask & DIM_IN) !== 0,
    hasOutput,
    usesOutput: hasOutput || (cliffDriverMask & DIM_OUT) !== 0,
    hasRequests,
    hasSplitCacheWrites: (activeMask & (DIM_CW_5M | DIM_CW_1H)) !== 0,
    hasBothTtl: (activeMask & (DIM_CW_5M | DIM_CW_1H)) === (DIM_CW_5M | DIM_CW_1H),
    hasAggregateCacheWrite: (activeMask & DIM_CW_AGG) !== 0,
    hasAnyTextInput,
    minTextInputCeiling: minTextInputCeiling < 0n ? 0n : minTextInputCeiling,
    inputCeiling: ceilingOf("input_tokens"),
    outputCeiling: ceilingOf("output_tokens"),
    requestsCeiling: ceilingOf("requests"),
    minChargeAtoms: compiled.effectiveMinChargeAtoms,
    maxChargeAtoms: compiled.effectiveMaxChargeAtoms,
  };
  fastLinearPlanCache.set(compiled, plan);
  return plan;
}
