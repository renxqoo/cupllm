import type { CacheWriteScope, Dimension } from "@gateway/ai/values";

export const TEXT_INPUT_DIMENSIONS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_write_tokens",
  "cache_write_5m_tokens",
  "cache_write_1h_tokens",
  "cache_write_12h_tokens",
] as const satisfies readonly Dimension[];

export type TextInputDimension = (typeof TEXT_INPUT_DIMENSIONS)[number];

export const TEXT_INPUT_DIMENSION_SET: ReadonlySet<string> = new Set<string>(TEXT_INPUT_DIMENSIONS);

const markedCacheWrites: Record<CacheWriteScope, readonly TextInputDimension[]> = {
  none: ["input_tokens", "cached_input_tokens"],
  "5m": ["input_tokens", "cached_input_tokens", "cache_write_tokens", "cache_write_5m_tokens"],
  any: TEXT_INPUT_DIMENSIONS,
};

export function reservableInputDimensions(
  active: readonly string[],
  scope: CacheWriteScope = "any",
): TextInputDimension[] {
  const priced = TEXT_INPUT_DIMENSIONS.filter((dimension) => active.includes(dimension));
  const reachable = priced.filter((dimension) => markedCacheWrites[scope].includes(dimension));
  return reachable.length > 0 ? reachable : priced;
}
