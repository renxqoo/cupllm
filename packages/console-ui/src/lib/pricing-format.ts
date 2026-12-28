import {
  hostedToolDimensions,
  type Dimension,
  type Operation,
} from '@gateway/ai/values'
import {
  formatDecimalRational,
  parseRational,
  reduceRational,
  type Rational,
  type TimeWindow,
} from '@gateway/kernel'
import { formatWithCurrencySymbol } from './currency-labels'
import { type CurrencyCatalog } from './currency-registry'
import {
  currencyDecimalsFor,
  formatRateMagnitude,
  parseRatePerMillionNumber,
} from './money'

export type OperationModality = 'text' | 'image' | 'video' | 'audio'

export const OPERATION_MODALITIES: Readonly<
  Record<Operation, OperationModality>
> = {
  chat: 'text',
  responses: 'text',
  messages: 'text',
  gemini: 'text',
  completions: 'text',
  embeddings: 'text',
  rerank: 'text',
  images: 'image',
  image_edits: 'image',
  videos: 'video',
  speech: 'audio',
  transcription: 'audio',
  translation: 'audio',
  music: 'audio',
  moderations: 'text',
  files: 'text',
  batches: 'text',
  services: 'text',
}

export function operationModality(operation: string): OperationModality {
  return Object.hasOwn(OPERATION_MODALITIES, operation)
    ? OPERATION_MODALITIES[operation as Operation]
    : 'text'
}

export const BASE_OPERATION_LABELS: Readonly<Record<Operation, string>> = {
  chat: '文本对话 (chat)',
  responses: 'Responses 接口 (responses)',
  messages: 'Messages 接口 (messages)',
  gemini: 'Gemini 接口 (gemini)',
  completions: '文本补全 (completions)',
  embeddings: '向量嵌入 (embeddings)',
  images: '图像生成 (images)',
  image_edits: '图像编辑 (image_edits)',
  speech: '语音合成 (speech)',
  transcription: '语音转文字 (transcription)',
  translation: '语音翻译 (translation)',
  files: '文件管理 (files)',
  batches: '批处理 (batches)',
  videos: '视频生成 (videos)',
  music: '音乐生成 (music)',
  rerank: '重排序 (rerank)',
  services: 'API 服务 (services)',
  moderations: '内容审核 (moderations)',
}

export function formatOperationLabel(
  operation: string,
  options?: {
    wildcardLabel?: string
    overrides?: Readonly<Record<string, string>>
  }
): string {
  if (operation === '*') return options?.wildcardLabel ?? '通用 (*)'
  if (options?.overrides && Object.hasOwn(options.overrides, operation)) {
    return options.overrides[operation]!
  }
  return Object.hasOwn(BASE_OPERATION_LABELS, operation)
    ? BASE_OPERATION_LABELS[operation as Operation]
    : operation
}

export const BASE_DIMENSION_LABELS: Readonly<
  Record<Dimension | 'reasoning_tokens', string>
> = {
  input_tokens: '输入 Token',
  output_tokens: '输出 Token',
  cached_input_tokens: '缓存读取',
  cache_write_tokens: '缓存写入',
  cache_write_5m_tokens: '缓存写入 (5m)',
  cache_write_1h_tokens: '缓存写入 (1h)',
  cache_write_12h_tokens: '缓存写入 (12h)',
  image_input_tokens: '图像输入 Token',
  image_output_tokens: '图像输出 Token',
  audio_input_tokens: '音频输入 Token',
  audio_output_tokens: '音频输出 Token',
  video_input_tokens: '视频输入 Token',
  reasoning_tokens: '推理 Token',
  requests: '单次请求',
  images: '图像数量',
  audio_ms: '音频时长 (ms)',
  music_ms: '音乐时长 (ms)',
  video_ms: '视频时长 (ms)',
  audio_seconds: '音频时长 (秒)',
  video_seconds: '视频时长 (秒)',
  characters: '输入字符数',
  web_search_calls: '联网搜索',
  code_interpreter_sessions: '代码解释器',
  file_search_calls: '文件检索',
  web_fetch_calls: '网页抓取',
  mcp_calls: 'MCP 调用',
  search_units: '搜索单位',
  pages: '文档页数',
}

export function formatDimensionLabel(
  dimension: string,
  overrides?: Readonly<Record<string, string>>
): string {
  if (overrides && Object.hasOwn(overrides, dimension)) {
    return overrides[dimension]!
  }
  return Object.hasOwn(BASE_DIMENSION_LABELS, dimension)
    ? BASE_DIMENSION_LABELS[dimension as Dimension | 'reasoning_tokens']
    : dimension
}

export const PER_MILLION_DIMENSIONS: ReadonlySet<string> = new Set<string>([
  'input_tokens',
  'output_tokens',
  'cached_input_tokens',
  'cache_write_tokens',
  'cache_write_5m_tokens',
  'cache_write_1h_tokens',
  'cache_write_12h_tokens',
  'reasoning_tokens',
  'image_input_tokens',
  'image_output_tokens',
  'audio_input_tokens',
  'audio_output_tokens',
  'video_input_tokens',
  'characters',
])

export function isPerMillionDimension(dimension: string): boolean {
  return PER_MILLION_DIMENSIONS.has(dimension) || dimension.endsWith('_tokens')
}

export function isDecimalUsageDimension(dimension: string): boolean {
  return dimension === 'audio_seconds' || dimension === 'video_seconds'
}

export const BASE_DIMENSION_UNIT_LABELS: Readonly<Record<string, string>> = {
  images: '张',
  video_seconds: '秒',
  audio_seconds: '秒',
  video_ms: 'ms',
  audio_ms: 'ms',
  music_ms: 'ms',
  pages: '页',
  requests: '次',
  search_units: '次',
  ...Object.fromEntries(hostedToolDimensions.map((tool) => [tool, '次'])),
}

export function formatDimensionUnit(
  dimension: string,
  options?: {
    overrides?: Readonly<Record<string, string>>
    defaultUnit?: string
  }
): string {
  if (options?.overrides && Object.hasOwn(options.overrides, dimension)) {
    return options.overrides[dimension]!
  }
  if (isPerMillionDimension(dimension)) return '1M'
  if (Object.hasOwn(BASE_DIMENSION_UNIT_LABELS, dimension)) {
    return BASE_DIMENSION_UNIT_LABELS[dimension]!
  }
  return options?.defaultUnit ?? '单位'
}

export const WEEKDAY_LABELS = [
  '周日',
  '周一',
  '周二',
  '周三',
  '周四',
  '周五',
  '周六',
] as const

export const WEEKDAY_OPTIONS: readonly {
  readonly value: number
  readonly label: string
}[] = WEEKDAY_LABELS.map((label, value) => ({ value, label }))

export function formatMinuteOfDay(minute: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.trunc(minute)))
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0')
  const mm = String(clamped % 60).padStart(2, '0')
  return `${hh}:${mm}`
}

export type FormatTimeWindowOptions = {
  everydayLabel?: string
  collapseCommonGroups?: boolean
  daySeparator?: string
  timezonePosition?: 'prefix' | 'suffix'
}

export function formatTimeWindow(
  window: TimeWindow,
  options?: FormatTimeWindowOptions
): string {
  const everydayLabel = options?.everydayLabel ?? '每天'
  const collapseCommonGroups = options?.collapseCommonGroups ?? true
  const daySeparator = options?.daySeparator ?? '、'
  const timezonePosition = options?.timezonePosition ?? 'suffix'

  const days = window.days_of_week
  let dayPrefix = everydayLabel
  if (days && days.length > 0 && days.length < 7) {
    const sorted = [...new Set(days)].sort((a, b) => a - b)
    const joined = sorted.join(',')
    if (collapseCommonGroups && joined === '1,2,3,4,5') {
      dayPrefix = '工作日'
    } else if (collapseCommonGroups && joined === '0,6') {
      dayPrefix = '周末'
    } else {
      dayPrefix = sorted
        .map((d) => WEEKDAY_LABELS[d] ?? String(d))
        .join(daySeparator)
    }
  }
  const range = `${formatMinuteOfDay(window.start_minute)}–${formatMinuteOfDay(window.end_minute)}`
  if (timezonePosition === 'prefix') {
    return `${window.timezone} · ${dayPrefix} ${range}`
  }
  return `${dayPrefix} ${range} (${window.timezone})`
}

export function formatTimeWindowsSummary(
  windows: readonly TimeWindow[],
  options?: FormatTimeWindowOptions & {
    emptyLabel?: string
    separator?: string
  }
): string {
  if (windows.length === 0) return options?.emptyLabel ?? '全时段生效'
  return windows
    .map((tw) => formatTimeWindow(tw, options))
    .join(options?.separator ?? '；')
}

export function atomRationalToDisplayRate(
  rate: Rational | undefined,
  currency: string,
  perMillion: boolean,
  registry?: CurrencyCatalog
): string {
  if (!rate) return ''
  const decimals = currencyDecimalsFor(currency, registry)
  const scale = 10n ** BigInt(decimals)
  const parsed = parseRational(rate)
  const num = parsed.numerator * (perMillion ? 1_000_000n : 1n)
  const den = parsed.denominator * scale
  return formatDecimalRational(reduceRational(num, den))
}

export function formatAtomRationalRate(
  rate: Rational,
  dimension: string,
  currency: string,
  options?: {
    registry?: CurrencyCatalog
    unitOverrides?: Readonly<Record<string, string>>
  }
): string {
  const exactDecimal = atomRationalToDisplayRate(
    rate,
    currency,
    isPerMillionDimension(dimension),
    options?.registry
  )
  const numeric = parseRatePerMillionNumber(exactDecimal)
  const formattedNumber =
    numeric !== null ? formatRateMagnitude(numeric) : exactDecimal
  return formatWithCurrencySymbol(formattedNumber, currency, {
    registry: options?.registry,
    unitSuffix: formatDimensionUnit(dimension, {
      overrides: options?.unitOverrides,
    }),
  })
}
