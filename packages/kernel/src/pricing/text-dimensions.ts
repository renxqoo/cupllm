import { DomainError } from "../errors.ts";
import type { CacheWriteScope, Dimension, Usage } from "@gateway/ai/values";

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
  return markedCacheWrites[scope].filter((dimension) => active.includes(dimension));
}

export function splitCacheDurations(total: bigint, short: bigint | null, hourly: bigint | null) {
  const remainder = total - (short ?? hourly ?? 0n);
  if (remainder < 0n) return undefined;
  return { short: short ?? remainder, hourly: hourly ?? (short === null ? 0n : remainder) };
}

export function standardCacheWriteTokens(usage: Usage): string {
  if (usage.cache_write_tokens === undefined)
    throw new DomainError("invalid_upstream_usage", "Missing total cache writes for 12h usage");
  return (
    BigInt(usage.cache_write_tokens) - BigInt(usage.cache_write_12h_tokens ?? "0")
  ).toString();
}

export function usageDimension(usage: Usage, dimension: keyof Usage): string | undefined {
  return dimension === "cache_write_5m_tokens" && usage.cache_write_12h_tokens !== undefined
    ? standardCacheWriteTokens(usage)
    : usage[dimension];
}

export function unpricedCacheWrites(
  total: bigint | null,
  short: bigint | null,
  long: bigint | null,
  shortPriced: boolean,
  longPriced: boolean,
): bigint {
  if (shortPriced && longPriced) return 0n;
  if (!shortPriced && !longPriced) return total ?? (short ?? 0n) + (long ?? 0n);
  const priced = shortPriced ? short : long;
  const ordinary = shortPriced ? long : short;
  return ordinary ?? (total !== null && priced !== null ? total - priced : 0n);
}
