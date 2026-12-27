import { MAX_LUA_SAFE_ATOMS } from "./money.ts";
import { DomainError } from "./errors.ts";
import {
  cacheWritePartitionMatches,
  count,
  dimensions,
  type Dimension,
  type Usage,
} from "@gateway/ai/values";

const pricedDimensions = new Set<string>(dimensions);
const ttlCacheWrites = ["cache_write_5m_tokens", "cache_write_1h_tokens"] as const;

function isExactCount(value: string): boolean {
  return count(value) !== undefined;
}

function isDecimalDurationString(value: string): boolean {
  const dot = value.indexOf(".");
  if (dot < 0) return isExactCount(value);
  if (!isExactCount(value.slice(0, dot))) return false;
  const fLen = value.length - dot - 1;
  if (fLen === 0 || fLen > 18) return false;
  for (let i = dot + 1; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

export function completeCacheWriteUsage(
  usage: Usage,
  aggregatePriced: boolean,
  fiveMinutesPriced: boolean,
  oneHourPriced: boolean,
): Usage {
  const total = usage.cache_write_tokens;
  const write5m = usage.cache_write_5m_tokens;
  const write1h = usage.cache_write_1h_tokens;
  if (!cacheWritePartitionMatches(total, write5m, write1h, usage.cache_write_12h_tokens)) {
    throw new DomainError("usage_alias_conflict", "Provider cache write partitions disagree");
  }
  if (total === "0" || (total === undefined && write5m === undefined && write1h === undefined))
    return usage;

  const needsTotal = aggregatePriced && total === undefined;
  if (
    (needsTotal && (write5m === undefined || write1h === undefined)) ||
    (fiveMinutesPriced && write5m === undefined) ||
    (oneHourPriced && write1h === undefined)
  ) {
    throw new DomainError(
      "invalid_upstream_usage",
      "Upstream omitted cache write usage required by pricing",
    );
  }
  if (needsTotal && write5m !== undefined && write1h !== undefined) {
    return { ...usage, cache_write_tokens: (BigInt(write5m) + BigInt(write1h)).toString() };
  }
  return usage;
}

export function partitionLongCacheWrites(usage: Usage): Usage {
  if (usage.cache_write_12h_tokens === undefined || usage.cache_write_12h_tokens === "0")
    return usage;
  if (usage.cache_write_tokens === undefined)
    throw new DomainError("invalid_upstream_usage", "Missing total cache writes for 12h usage");
  return {
    ...usage,
    cache_write_tokens: (
      BigInt(usage.cache_write_tokens) - BigInt(usage.cache_write_12h_tokens)
    ).toString(),
  };
}

export function rateUnpricedCacheAsInput(
  usage: Usage,
  isPriced: (dimension: Dimension) => boolean,
): Usage {
  if (usage.input_tokens === undefined || !isPriced("input_tokens")) return usage;
  let unpriced = isPriced("cached_input_tokens") ? 0n : BigInt(usage.cached_input_tokens ?? "0");
  if (!isPriced("cache_write_tokens")) {
    const { cache_write_5m_tokens: write5m, cache_write_1h_tokens: write1h } = usage;
    const total =
      usage.cache_write_tokens !== undefined
        ? BigInt(usage.cache_write_tokens)
        : BigInt(write5m ?? "0") + BigInt(write1h ?? "0");
    const ambiguous =
      (isPriced("cache_write_5m_tokens") && write5m === undefined) ||
      (isPriced("cache_write_1h_tokens") && write1h === undefined);
    if (!ambiguous) {
      unpriced += total;
      for (const dim of ttlCacheWrites) if (isPriced(dim)) unpriced -= BigInt(usage[dim] ?? "0");
    }
  }
  if (unpriced === 0n) return usage;
  return { ...usage, input_tokens: (BigInt(usage.input_tokens) + unpriced).toString() };
}

const MAX_SUPPLIER_ATOMS = (1n << 63n) - 1n;
const MAX_QUANTITY = BigInt(Number.MAX_SAFE_INTEGER);

export function assertRecordableCost(side: "CUSTOMER" | "SUPPLIER", atoms: bigint): void {
  if (atoms < 0n || atoms > (side === "CUSTOMER" ? MAX_LUA_SAFE_ATOMS : MAX_SUPPLIER_ATOMS))
    throw new DomainError("cost_out_of_range", `A cost of ${atoms} atoms cannot be recorded`);
}

export function assertRecordableUsage(usage: Usage): void {
  for (const [dimension, quantity] of Object.entries(usage)) {
    const [whole, fraction] = quantity.split(".");
    if (!whole || !/^\d+$/.test(whole)) continue;
    const count = BigInt(whole);
    if (count > MAX_QUANTITY || (count === MAX_QUANTITY && fraction && /[1-9]/.test(fraction)))
      throw new DomainError("cost_out_of_range", `${dimension} is beyond the recordable range`);
  }
}

export function validateUsage(usage: Usage): void {
  const obj = usage as Record<string, unknown>;
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    const value = obj[key];
    if (key !== "reasoning_tokens" && !pricedDimensions.has(key))
      throw new TypeError("Unknown usage dimension");
    const decimal = key === "audio_seconds" || key === "video_seconds";
    if (
      typeof value !== "string" ||
      !(decimal ? isDecimalDurationString(value) : isExactCount(value))
    )
      throw new TypeError("Usage counters must be exact nonnegative integers or decimal durations");
  }
  if (
    !cacheWritePartitionMatches(
      usage.cache_write_tokens,
      usage.cache_write_5m_tokens,
      usage.cache_write_1h_tokens,
      usage.cache_write_12h_tokens,
    )
  )
    throw new TypeError("Provider cache write partitions disagree");
  if (
    usage.reasoning_tokens !== undefined &&
    usage.output_tokens !== undefined &&
    BigInt(usage.reasoning_tokens) > BigInt(usage.output_tokens)
  )
    throw new TypeError("Reasoning usage exceeds total output");
}
