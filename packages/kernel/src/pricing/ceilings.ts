import { hostedToolDimensions, type Dimension } from "@gateway/ai/values";
import { MEDIA_INPUT_DIMENSIONS, MEDIA_OUTPUT_DIMENSIONS } from "./media-partition.ts";
import { isNonNegIntString } from "./rational.ts";
import { TEXT_INPUT_DIMENSIONS, TEXT_INPUT_DIMENSION_SET } from "./text-dimensions.ts";
import type { RateCard } from "./types.ts";

type ModelLimits = { readonly contextWindow: number; readonly maxOutputTokens: number };
const HOSTED_TOOL_DIMS: ReadonlySet<Dimension> = new Set<Dimension>(hostedToolDimensions);
const FORMULA_TOKEN_DIMENSIONS = [
  ...TEXT_INPUT_DIMENSIONS,
  ...MEDIA_INPUT_DIMENSIONS,
  ...MEDIA_OUTPUT_DIMENSIONS,
  "output_tokens",
] as const;

export function formulaTokenDimensions(ceilings: RateCard["ceilings"]) {
  return FORMULA_TOKEN_DIMENSIONS.filter(
    (dimension) =>
      dimension === "input_tokens" ||
      dimension === "cached_input_tokens" ||
      dimension === "output_tokens" ||
      ceilings[dimension] === undefined,
  );
}

export function defaultCeilingForDimension(
  dim: Dimension | "reasoning_tokens",
  model?: ModelLimits,
): string {
  if (
    dim === "output_tokens" ||
    dim === "reasoning_tokens" ||
    (model && MEDIA_OUTPUT_DIMENSIONS.some((key) => key === dim))
  )
    return String(Math.max(1, model?.maxOutputTokens ?? 16_384));
  if (HOSTED_TOOL_DIMS.has(dim)) return "100";
  switch (dim) {
    case "images":
      return "10";
    case "video_seconds":
      return "600";
    case "audio_seconds":
      return "3600";
    case "audio_ms":
    case "video_ms":
    case "music_ms":
      return "3600000";
    case "characters":
      return "1000000";
    case "requests":
      return "1";
    case "pages":
      return "1000";
    case "search_units":
      return "100";
    default:
      return String(Math.max(1, model?.contextWindow ?? 128_000));
  }
}

export function fillCeilings(
  configured: RateCard["ceilings"],
  needed: Iterable<Dimension>,
  model?: ModelLimits,
): RateCard["ceilings"] {
  let filled: RateCard["ceilings"] | undefined;
  for (const dim of needed) {
    const existing = configured[dim];
    if (
      existing !== undefined &&
      (!model || (dim !== "output_tokens" && !TEXT_INPUT_DIMENSION_SET.has(dim)))
    )
      continue;
    let limit = defaultCeilingForDimension(dim, model);
    if (
      existing !== undefined &&
      (!isNonNegIntString(existing) || BigInt(existing) >= BigInt(limit))
    )
      continue;
    const subset = configured.cache_write_12h_tokens;
    if (
      dim === "cache_write_tokens" &&
      existing === undefined &&
      isNonNegIntString(subset) &&
      BigInt(subset) > BigInt(limit)
    )
      limit = subset;
    filled ??= { ...configured };
    filled[dim] = limit;
  }
  return filled ?? configured;
}
