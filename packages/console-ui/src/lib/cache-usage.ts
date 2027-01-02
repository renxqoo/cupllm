import { type UsageDailyRollupView } from '@gateway/contracts/console-types'

export type CacheWrites = Pick<
  UsageDailyRollupView,
  'cache_write_5m_tokens' | 'cache_write_1h_tokens' | 'cache_write_12h_tokens'
>

export function totalCacheWrites(row: CacheWrites) {
  return (
    BigInt(row.cache_write_5m_tokens) +
    BigInt(row.cache_write_1h_tokens) +
    BigInt(row.cache_write_12h_tokens)
  )
}

export function formatCacheWrites(row: CacheWrites) {
  const format = (n: string) => BigInt(n).toLocaleString('zh-CN')
  return `缓存写入 · 标准/5m ${format(row.cache_write_5m_tokens)} · 1h ${format(row.cache_write_1h_tokens)} · 12h ${format(row.cache_write_12h_tokens)}`
}
