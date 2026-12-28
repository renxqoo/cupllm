import { DomainError } from "../errors.ts";
import { validateUsage } from "../validation.ts";
import { dimensions, type AttrValue, type Usage } from "@gateway/ai/values";
import { compileSnapshot, type CompiledSnapshot } from "./compile-snapshot.ts";
import {
  computeCliffDriverSum,
  evaluateStructuredSnapshot,
  hasRequiredSnapshotTokenUsage,
} from "./eval-structured.ts";
import { tryEvaluateFastLinearBreakdown } from "./fast-linear.ts";
import {
  evaluateCompiledFormula,
  scaleAtomsToMajorRational,
  scaleMajorRationalToAtoms,
} from "./formula-eval.ts";
import { ceilRational, multiplyRational, ZERO_RATIONAL } from "./rational.ts";
import type {
  CostBreakdown,
  CostComponentBreakdown,
  ExactRational,
  PricingSnapshot,
} from "./types.ts";

export {
  compileSnapshot,
  computeCliffDriverSum,
  dimensions,
  hasRequiredSnapshotTokenUsage,
  type CompiledSnapshot,
};

export type EvaluateSnapshotOptions = {
  inputCharacters?: string | undefined;
  forcedCliffTierIndex?: number | null | undefined;
  collectBreakdown?: boolean;
  skipRequiredTokenCheck?: boolean;
  requireRatedDimensions?: boolean;
  requestMetrics?: Readonly<Record<string, string>> | undefined;
  customMetrics?: Readonly<Record<string, string>> | undefined;
  baselineCustomMetrics?: Readonly<Record<string, string>> | undefined;
  attrs?: Readonly<Record<string, AttrValue>> | undefined;
  estimatedInputTokens?: number | undefined;
  outputBound?: number | undefined;
};

type UsageNormalizationFlags = {
  readonly hasSplitCacheWrites: boolean;
  readonly hasAggregateCacheWrite: boolean;
  readonly hasReasoningRate: boolean;
};

const normalizationFlagsCache = new WeakMap<CompiledSnapshot, UsageNormalizationFlags>();

function getUsageNormalizationFlags(compiled: CompiledSnapshot): UsageNormalizationFlags {
  let flags = normalizationFlagsCache.get(compiled);
  if (!flags) {
    const { card } = compiled;
    flags = {
      hasSplitCacheWrites:
        card.activeDimensions.includes("cache_write_5m_tokens") ||
        card.activeDimensions.includes("cache_write_1h_tokens"),
      hasAggregateCacheWrite: card.activeDimensions.includes("cache_write_tokens"),
      hasReasoningRate:
        card.reasoningRate !== null ||
        (card.cliff?.tiers.some((tier) => tier.reasoningRate !== null) ?? false),
    };
    normalizationFlagsCache.set(compiled, flags);
  }
  return flags;
}

export function splitCacheWrites(usage: Usage): Usage {
  const total = usage.cache_write_tokens;
  if (total === undefined || usage.cache_write_12h_tokens !== undefined) return usage;
  const five = usage.cache_write_5m_tokens;
  const hour = usage.cache_write_1h_tokens;
  if (five !== undefined && hour !== undefined) return usage;
  const remainder = BigInt(total) - BigInt(five ?? hour ?? "0");
  if (remainder < 0n) return usage;
  return {
    ...usage,
    cache_write_5m_tokens: five ?? remainder.toString(),
    cache_write_1h_tokens: hour ?? (five === undefined ? "0" : remainder.toString()),
  };
}

export function normalizeUsageForSnapshot(compiled: CompiledSnapshot, usage: Usage): Usage {
  const { hasSplitCacheWrites, hasAggregateCacheWrite, hasReasoningRate } =
    getUsageNormalizationFlags(compiled);

  let normalized = usage;
  if (hasSplitCacheWrites && !hasAggregateCacheWrite) {
    normalized = splitCacheWrites(usage);
  } else if (
    !hasSplitCacheWrites &&
    hasAggregateCacheWrite &&
    normalized.cache_write_tokens === undefined &&
    (normalized.cache_write_5m_tokens !== undefined ||
      normalized.cache_write_1h_tokens !== undefined)
  ) {
    const total =
      BigInt(normalized.cache_write_5m_tokens ?? "0") +
      BigInt(normalized.cache_write_1h_tokens ?? "0");
    normalized = {
      ...normalized,
      cache_write_tokens: total.toString(),
    };
  }
  if (
    hasReasoningRate &&
    normalized.output_tokens !== undefined &&
    normalized.reasoning_tokens === undefined
  ) {
    normalized = {
      ...normalized,
      reasoning_tokens: "0",
    };
  }
  return normalized;
}

function evaluateFormulaSnapshot(
  compiled: CompiledSnapshot,
  rawUsage: Usage,
  options?: EvaluateSnapshotOptions,
): CostBreakdown {
  const { snapshot, card } = compiled;
  const formula = card.formula!;
  validateUsage(rawUsage);
  let supplierCostMajor: ExactRational | undefined;
  if (formula.usesSupplierCost) {
    if (!compiled.baselineSupplier) {
      throw new DomainError(
        "tariff_unavailable",
        "Baseline supplier pricing snapshot is required for supplier_cost formula",
      );
    }
    const supBreakdown = evaluateCompiledSnapshotInternal(compiled.baselineSupplier, rawUsage, {
      ...options,
      customMetrics: options?.baselineCustomMetrics,
      collectBreakdown: false,
    });
    const supPre: ExactRational = {
      numerator: BigInt(supBreakdown.pre_modifier_numerator),
      denominator: BigInt(supBreakdown.pre_modifier_denominator),
    };
    const supExactAtoms =
      supBreakdown.clamped_by !== null
        ? { numerator: supBreakdown.total_atoms, denominator: 1n }
        : multiplyRational(supPre, compiled.baselineSupplier.combinedMultiplier);
    supplierCostMajor = scaleAtomsToMajorRational(
      supExactAtoms,
      snapshot.base_currency,
      compiled.baseCurrencyDecimals,
    );
  }
  const collect = options?.collectBreakdown === true;
  const evalRes = evaluateCompiledFormula(
    formula.expr,
    {
      usage: rawUsage,
      inputCharacters: options?.inputCharacters,
      requestMetrics: options?.requestMetrics,
      customMetrics: options?.customMetrics,
      attrs: options?.attrs ?? snapshot.formula_context?.attrs,
      runtimeContext: snapshot.formula_context,
      supplierCostMajor,
      estimatedInputTokens: options?.estimatedInputTokens,
      outputBound: options?.outputBound,
    },
    collect,
  );
  const totalRational = scaleMajorRationalToAtoms(
    evalRes.totalMajor,
    snapshot.base_currency,
    compiled.baseCurrencyDecimals,
  );
  const finalRational = multiplyRational(totalRational, compiled.combinedMultiplier);
  const rawAtoms = ceilRational(finalRational);
  let totalAtoms = rawAtoms;
  let clampedBy: "MIN_CHARGE" | "MAX_CHARGE" | null = null;
  if (compiled.effectiveMinChargeAtoms !== null && totalAtoms < compiled.effectiveMinChargeAtoms) {
    totalAtoms = compiled.effectiveMinChargeAtoms;
    clampedBy = "MIN_CHARGE";
  }
  if (compiled.effectiveMaxChargeAtoms !== null && totalAtoms > compiled.effectiveMaxChargeAtoms) {
    totalAtoms = compiled.effectiveMaxChargeAtoms;
    clampedBy = "MAX_CHARGE";
  }
  const components: CostComponentBreakdown[] = collect
    ? evalRes.terms.map((t) => {
        const termAtoms = scaleMajorRationalToAtoms(
          t.value.numerator < 0n ? ZERO_RATIONAL : t.value,
          snapshot.base_currency,
          compiled.baseCurrencyDecimals,
        );
        return {
          dimension: t.name,
          curve: "FORMULA" as const,
          raw_quantity: "1",
          quantized_quantity: "1",
          numerator: termAtoms.numerator.toString(),
          denominator: termAtoms.denominator.toString(),
        };
      })
    : [];
  return {
    currency: snapshot.currency,
    rate_card_id: snapshot.rate_card_id,
    matched_cliff_tier_index: null,
    components,
    pre_modifier_numerator: totalRational.numerator.toString(),
    pre_modifier_denominator: totalRational.denominator.toString(),
    combined_multiplier: snapshot.combined_multiplier,
    raw_atoms: rawAtoms,
    clamped_by: clampedBy,
    total_atoms: totalAtoms,
  };
}

export function evaluateCompiledSnapshotInternal(
  compiled: CompiledSnapshot,
  rawUsage: Usage,
  options?: EvaluateSnapshotOptions,
): CostBreakdown {
  if (compiled.card.formula !== null) {
    return evaluateFormulaSnapshot(compiled, rawUsage, options);
  }
  if (options?.collectBreakdown !== true) {
    const fast = tryEvaluateFastLinearBreakdown(compiled, rawUsage, options);
    if (fast !== null) return fast;
  }
  return evaluateStructuredSnapshot(compiled, rawUsage, options);
}

export function evaluateSnapshotAtoms(
  snapshot: PricingSnapshot,
  usage: Usage,
  options?: EvaluateSnapshotOptions,
): bigint {
  return evaluateCompiledSnapshotInternal(compileSnapshot(snapshot), usage, {
    requireRatedDimensions: true,
    ...options,
    collectBreakdown: false,
  }).total_atoms;
}
