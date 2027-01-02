import type { UsageDailyRollupView } from "@gateway/contracts";

type CacheUsage = Pick<
  UsageDailyRollupView,
  "cache_read_tokens" | "cache_write_5m_tokens" | "cache_write_1h_tokens" | "cache_write_12h_tokens"
>;

export function sumCacheUsage(rows: readonly CacheUsage[]): CacheUsage {
  let read = 0n,
    standard = 0n,
    hourly = 0n,
    extended = 0n;
  for (const row of rows) {
    read += BigInt(row.cache_read_tokens);
    standard += BigInt(row.cache_write_5m_tokens);
    hourly += BigInt(row.cache_write_1h_tokens);
    extended += BigInt(row.cache_write_12h_tokens);
  }
  return {
    cache_read_tokens: read.toString(),
    cache_write_5m_tokens: standard.toString(),
    cache_write_1h_tokens: hourly.toString(),
    cache_write_12h_tokens: extended.toString(),
  };
}
