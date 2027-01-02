import { hostedToolDimensions, type Dimension } from "@gateway/ai/values";
import { DomainError } from "../errors.ts";
import type { ReservationOutputBound } from "../reservation.ts";
import { compareRational, multiplyRational, UNIT_RATIONAL, ZERO_RATIONAL } from "./rational.ts";
import { isAffineNonDecreasingInTextDims } from "./formula-affine.ts";
import { TEXT_INPUT_DIMENSION_SET, reservableInputDimensions } from "./text-dimensions.ts";
import type { CompiledFormulaExpr, CompiledFormulaSpec } from "./formula-ast.ts";
import { MEDIA_OUTPUT_DIMENSIONS } from "./media-partition.ts";
import { defaultCeilingForDimension } from "./ceilings.ts";
import { assertUnderCeiling, parseQtyString } from "./formula-eval.ts";
import {
  evalIntervalExpr,
  pointInterval,
  type IntervalEnv,
  type IntervalValue,
  type NumInterval,
} from "./interval-math.ts";
import type {
  ExactRational,
  FormulaRuntimeContext,
  SnapshotReservationMeasurement,
} from "./types.ts";

export { isAffineNonDecreasingInTextDims };

const HOSTED_TOOL_SET = new Set<string>(hostedToolDimensions);

function countRational(count: number, label: string, allowZero = true): ExactRational {
  if (!Number.isSafeInteger(count) || count < (allowZero ? 0 : 1)) {
    throw new DomainError("billing_ceiling", `Invalid reservation measurement for ${label}`);
  }
  return { numerator: BigInt(count), denominator: 1n };
}

function upTo(hi: ExactRational): NumInterval {
  return { lo: ZERO_RATIONAL, hi };
}

function defaultReserveCeiling(
  dim: string,
  ceilings: Partial<Record<Dimension, string>>,
): ExactRational {
  const key = dim === "reasoning_tokens" ? dim : (dim as Dimension);
  const raw = key === "reasoning_tokens" ? undefined : ceilings[key];
  return parseQtyString(raw ?? defaultCeilingForDimension(key));
}

function buildTextDimDomains(
  activeExpr: CompiledFormulaExpr,
  baseDims: Map<string, NumInterval>,
  ceilings: Partial<Record<Dimension, string>>,
  { estimatedInputTokens, cacheWrites }: SnapshotReservationMeasurement,
): Map<string, NumInterval>[] {
  const referencedTextDims = reservableInputDimensions(
    activeExpr.referencedDimensions,
    cacheWrites,
  );
  if (referencedTextDims.length === 0) return [baseDims];

  if (estimatedInputTokens === undefined || estimatedInputTokens === 0) {
    const fallback = new Map(baseDims);
    for (const d of referencedTextDims) {
      fallback.set(d, { lo: ZERO_RATIONAL, hi: defaultReserveCeiling(d, ceilings) });
    }
    return [fallback];
  }
  const est = countRational(estimatedInputTokens, "estimatedInputTokens", true);
  const hasAggCacheWrite = referencedTextDims.includes("cache_write_tokens");
  const hasSubCacheWrite =
    referencedTextDims.includes("cache_write_5m_tokens") ||
    referencedTextDims.includes("cache_write_1h_tokens") ||
    referencedTextDims.includes("cache_write_12h_tokens");
  const textDimsDisjoint = !(hasAggCacheWrite && hasSubCacheWrite);

  if (textDimsDisjoint && isAffineNonDecreasingInTextDims(activeExpr)) {
    const corners: Map<string, NumInterval>[] = [];
    for (const activeDim of referencedTextDims) {
      const corner = new Map(baseDims);
      for (const d of referencedTextDims) {
        corner.set(d, d === activeDim ? pointInterval(est) : pointInterval(ZERO_RATIONAL));
      }
      corners.push(corner);
    }
    return corners;
  }

  const fullBox = new Map(baseDims);
  for (const d of referencedTextDims) {
    fullBox.set(d, { lo: ZERO_RATIONAL, hi: est });
  }
  return [fullBox];
}

export function evaluateFormulaReservationMajor(input: {
  readonly formula: CompiledFormulaSpec;
  readonly ceilings: Partial<Record<Dimension, string>>;
  readonly measurement: SnapshotReservationMeasurement;
  readonly outputBound: ReservationOutputBound;
  readonly runtimeContext?: FormulaRuntimeContext | undefined;
  readonly supplierReserveMajor?: ExactRational | undefined;
}): ExactRational {
  const { formula, ceilings, measurement, outputBound, runtimeContext, supplierReserveMajor } =
    input;
  const activeExpr = formula.reserveExpr ?? formula.expr;

  if (
    measurement.estimatedInputTokens !== undefined &&
    (!Number.isSafeInteger(measurement.estimatedInputTokens) ||
      measurement.estimatedInputTokens < 0)
  ) {
    throw new DomainError(
      "billing_ceiling",
      "estimatedInputTokens must be a nonnegative safe integer",
    );
  }
  const perOutputCap =
    outputBound === "ceiling"
      ? defaultReserveCeiling("output_tokens", ceilings)
      : countRational(outputBound, "outputBound", true);
  const outputs = countRational(
    measurement.candidates ?? measurement.images ?? 1,
    "candidates",
    false,
  );
  const outCap = multiplyRational(perOutputCap, outputs);
  const baseDims = new Map<string, NumInterval>();
  baseDims.set("requests", pointInterval(UNIT_RATIONAL));
  baseDims.set("output_tokens", { lo: ZERO_RATIONAL, hi: outCap });
  baseDims.set("reasoning_tokens", { lo: ZERO_RATIONAL, hi: outCap });

  if (measurement.inputCharacters !== undefined) {
    const chars = parseQtyString(measurement.inputCharacters);
    assertUnderCeiling(chars, ceilings.characters, "characters");
    baseDims.set("characters", pointInterval(chars));
  } else if (activeExpr.referencedDimensions.includes("characters")) {
    baseDims.set("characters", {
      lo: ZERO_RATIONAL,
      hi: defaultReserveCeiling("characters", ceilings),
    });
  }

  if (measurement.images !== undefined) {
    const imgs = countRational(measurement.images, "images", false);
    assertUnderCeiling(imgs, ceilings.images, "images");
    baseDims.set("images", upTo(imgs));
  } else if (activeExpr.referencedDimensions.includes("images")) {
    baseDims.set("images", { lo: ZERO_RATIONAL, hi: defaultReserveCeiling("images", ceilings) });
  }

  if (measurement.pages !== undefined) {
    const pgs = countRational(measurement.pages, "pages", false);
    assertUnderCeiling(pgs, ceilings.pages, "pages");
    baseDims.set("pages", upTo(pgs));
  } else if (activeExpr.referencedDimensions.includes("pages")) {
    baseDims.set("pages", { lo: ZERO_RATIONAL, hi: defaultReserveCeiling("pages", ceilings) });
  }

  if (measurement.searchUnits !== undefined) {
    const units = countRational(measurement.searchUnits, "search_units", false);
    assertUnderCeiling(units, ceilings.search_units, "search_units");
    baseDims.set("search_units", upTo(units));
  } else if (activeExpr.referencedDimensions.includes("search_units")) {
    baseDims.set("search_units", {
      lo: ZERO_RATIONAL,
      hi: defaultReserveCeiling("search_units", ceilings),
    });
  }

  for (const dim of ["audio_seconds", "video_seconds"] as const) {
    const explicit = measurement.durationSeconds?.[dim];
    if (explicit !== undefined) {
      const sec = parseQtyString(explicit);
      assertUnderCeiling(sec, ceilings[dim], dim);
      baseDims.set(dim, upTo(sec));
    } else if (activeExpr.referencedDimensions.includes(dim)) {
      baseDims.set(dim, { lo: ZERO_RATIONAL, hi: defaultReserveCeiling(dim, ceilings) });
    }
  }
  for (const dim of ["audio_ms", "music_ms", "video_ms"] as const) {
    const explicit = measurement.durationMs?.[dim];
    if (explicit !== undefined) {
      const ms = countRational(explicit, dim, true);
      assertUnderCeiling(ms, ceilings[dim], dim);
      baseDims.set(dim, upTo(ms));
    } else if (activeExpr.referencedDimensions.includes(dim)) {
      baseDims.set(dim, { lo: ZERO_RATIONAL, hi: defaultReserveCeiling(dim, ceilings) });
    }
  }

  for (const dim of activeExpr.referencedDimensions) {
    if (HOSTED_TOOL_SET.has(dim)) {
      const authorized =
        measurement.authorizedHostedTools === undefined ||
        (measurement.authorizedHostedTools !== null &&
          measurement.authorizedHostedTools.has(dim as (typeof hostedToolDimensions)[number]));
      if (!authorized) {
        baseDims.set(dim, pointInterval(ZERO_RATIONAL));
      } else {
        const cap = measurement.maxToolCalls?.[dim as (typeof hostedToolDimensions)[number]];
        const hi =
          cap !== undefined
            ? (() => {
                const calls = countRational(cap, dim, true);
                assertUnderCeiling(calls, ceilings[dim as Dimension], dim);
                return calls;
              })()
            : defaultReserveCeiling(dim, ceilings);
        baseDims.set(dim, { lo: ZERO_RATIONAL, hi });
      }
      continue;
    }
    if (!baseDims.has(dim) && !TEXT_INPUT_DIMENSION_SET.has(dim)) {
      const ceiling = defaultReserveCeiling(dim, ceilings);
      const hi = MEDIA_OUTPUT_DIMENSIONS.some((key) => key === dim)
        ? multiplyRational(ceiling, outputs)
        : ceiling;
      baseDims.set(dim, { lo: ZERO_RATIONAL, hi });
    }
  }

  const reqValues = new Map<string, NumInterval>();
  reqValues.set(
    "n",
    pointInterval(
      measurement.requestMetrics?.n !== undefined
        ? parseQtyString(measurement.requestMetrics.n)
        : UNIT_RATIONAL,
    ),
  );
  reqValues.set(
    "est_input_tokens",
    measurement.estimatedInputTokens !== undefined && measurement.estimatedInputTokens > 0
      ? pointInterval(countRational(measurement.estimatedInputTokens, "estimatedInputTokens", true))
      : upTo(defaultReserveCeiling("input_tokens", ceilings)),
  );
  reqValues.set("output_bound", outputBound === "ceiling" ? upTo(outCap) : pointInterval(outCap));
  if (measurement.requestMetrics) {
    for (const [k, v] of Object.entries(measurement.requestMetrics)) {
      if (k === "output_bound") continue;
      reqValues.set(k, pointInterval(parseQtyString(v)));
    }
  }

  const customIntervals = new Map<string, NumInterval>();
  for (const ext of formula.customExtractors) {
    if (ext.source === "request") {
      const v = parseQtyString(measurement.customMetrics?.[ext.name] ?? ext.default_value);
      assertUnderCeiling(v, ext.ceiling, ext.name);
      customIntervals.set(ext.name, pointInterval(v));
    } else {
      const ceilVal = parseQtyString(ext.ceiling);
      customIntervals.set(ext.name, { lo: ZERO_RATIONAL, hi: ceilVal });
    }
  }

  const domains = buildTextDimDomains(activeExpr, baseDims, ceilings, measurement);
  const supplierInterval = supplierReserveMajor
    ? { lo: ZERO_RATIONAL, hi: supplierReserveMajor }
    : undefined;
  const attrs = measurement.attrs ?? runtimeContext?.attrs;

  let bestHi = ZERO_RATIONAL;
  const stmts = activeExpr.statements;
  const locals: IntervalValue[] = [];
  for (const dimIntervals of domains) {
    const iEnv: IntervalEnv = {
      dimIntervals,
      reqValues,
      customIntervals,
      attrs,
      runtimeContext,
      supplierInterval,
    };
    for (let i = 0; i < stmts.length; i++) {
      locals[i] = evalIntervalExpr(stmts[i]!.expr, locals, iEnv);
    }
    const res = evalIntervalExpr(activeExpr.result, locals, iEnv) as {
      kind: "num";
      range: NumInterval;
    };
    if (compareRational(res.range.hi, bestHi) > 0) {
      bestHi = res.range.hi;
    }
  }
  return bestHi;
}
