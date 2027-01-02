import {
  standardCacheWriteTokens,
  unpricedCacheWrites,
  splitCacheDurations,
} from "./pricing/text-dimensions.ts";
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
  return {
    ...usage,
    cache_write_tokens: standardCacheWriteTokens(usage),
  };
}

export function rateUnpricedCacheAsInput(
  usage: Usage,
  isPriced: (dimension: Dimension) => boolean,
): Usage {
  if (usage.input_tokens === undefined || !isPriced("input_tokens")) return usage;
  let unpriced = isPriced("cached_input_tokens") ? 0n : BigInt(usage.cached_input_tokens ?? "0");
  if (!isPriced("cache_write_tokens")) {
    const quantity = (raw: string | undefined) => (raw === undefined ? null : BigInt(raw));
    unpriced += unpricedCacheWrites(
      quantity(usage.cache_write_tokens),
      quantity(usage.cache_write_5m_tokens),
      quantity(usage.cache_write_1h_tokens),
      isPriced("cache_write_5m_tokens"),
      isPriced("cache_write_1h_tokens"),
    );
  }
  if (unpriced === 0n) return usage;
  return { ...usage, input_tokens: (BigInt(usage.input_tokens) + unpriced).toString() };
}

const MAX_SUPPLIER_ATOMS = (1n << 63n) - 1n;
const MAX_QUANTITY = BigInt(Number.MAX_SAFE_INTEGER);

export function splitCacheWrites(usage: Usage): Usage {
  const total = usage.cache_write_tokens;
  if (total === undefined || usage.cache_write_12h_tokens !== undefined) return usage;
  const five = usage.cache_write_5m_tokens;
  const hour = usage.cache_write_1h_tokens;
  if (five !== undefined && hour !== undefined) return usage;
  const split = splitCacheDurations(
    BigInt(total),
    five === undefined ? null : BigInt(five),
    hour === undefined ? null : BigInt(hour),
  );
  if (!split) return usage;
  return {
    ...usage,
    cache_write_5m_tokens: split.short.toString(),
    cache_write_1h_tokens: split.hourly.toString(),
  };
}

const ZERO_CACHE_WRITE_BUCKETS = Object.freeze({
  cacheWrite5mTokens: 0n,
  cacheWrite1hTokens: 0n,
  cacheWrite12hTokens: 0n,
});

export function cacheWriteBuckets(usage: Usage) {
  if (
    usage.cache_write_tokens === undefined &&
    usage.cache_write_5m_tokens === undefined &&
    usage.cache_write_1h_tokens === undefined &&
    usage.cache_write_12h_tokens === undefined
  ) {
    return ZERO_CACHE_WRITE_BUCKETS;
  }
  const writes = splitCacheWrites(usage);
  const total =
    writes.cache_write_tokens !== undefined
      ? BigInt(writes.cache_write_tokens)
      : BigInt(writes.cache_write_5m_tokens ?? "0") + BigInt(writes.cache_write_1h_tokens ?? "0");
  if (total > MAX_QUANTITY) return ZERO_CACHE_WRITE_BUCKETS;
  const hourly = BigInt(writes.cache_write_1h_tokens ?? "0");
  const long = BigInt(writes.cache_write_12h_tokens ?? "0");
  return {
    cacheWrite5mTokens: total - hourly - long,
    cacheWrite1hTokens: hourly,
    cacheWrite12hTokens: long,
  };
}

export function assertRecordableCost(side: "CUSTOMER" | "SUPPLIER", atoms: bigint): void {
  if (atoms < 0n || atoms > (side === "CUSTOMER" ? MAX_LUA_SAFE_ATOMS : MAX_SUPPLIER_ATOMS))
    throw new DomainError("cost_out_of_range", `A cost of ${atoms} atoms cannot be recorded`);
}

export function assertRecordableUsage(usage: Usage): void {
  for (const dimension in usage) {
    if (!Object.hasOwn(usage, dimension)) continue;
    const quantity = (usage as Record<string, string | undefined>)[dimension];
    if (!quantity) continue;
    const dot = quantity.indexOf(".");
    const wholeLen = dot === -1 ? quantity.length : dot;
    if (wholeLen <= 12) continue;
    const whole = dot === -1 ? quantity : quantity.slice(0, dot);
    if (!/^\d+$/.test(whole)) continue;
    const count = BigInt(whole);
    const fraction = dot === -1 ? "" : quantity.slice(dot + 1);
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
