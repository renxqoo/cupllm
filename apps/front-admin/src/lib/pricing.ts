import { type Dimension, type Operation } from '@gateway/ai/values'
import {
  buildDecimalsMap,
  formatRateWithCurrency,
  type CurrencyRegistry,
} from '@gateway/console-ui/lib/money'
import {
  atomRationalToDisplayRate,
  formatAtomRationalRate,
  formatDimensionLabel,
  formatDimensionUnit,
  formatMinuteOfDay,
  formatOperationLabel,
  formatTimeWindow,
  formatTimeWindowsSummary as formatSharedTimeWindowsSummary,
  isPerMillionDimension,
  operationModality as sharedOperationModality,
  WEEKDAY_OPTIONS,
  type OperationModality,
} from '@gateway/console-ui/lib/pricing-format'
import {
  formatDecimalRational,
  formatRational,
  parseRateInput,
  perMillionRateToAtomRational,
  perUnitRateToAtomRational,
  reduceRational,
  type Rational,
  type TimeWindow,
} from '@gateway/kernel'
import { type PricingOperation, type PriceVersionView } from '@/api/pricing'

export {
  atomRationalToDisplayRate,
  formatMinuteOfDay,
  isPerMillionDimension,
  WEEKDAY_OPTIONS,
}

export type OperationOption = {
  readonly value: PricingOperation
  readonly label: string
  readonly modality: OperationModality
}

const ADMIN_OPERATION_ORDER: readonly PricingOperation[] = [
  '*',
  'chat',
  'responses',
  'messages',
  'gemini',
  'completions',
  'embeddings',
  'rerank',
  'images',
  'image_edits',
  'videos',
  'speech',
  'transcription',
  'translation',
  'music',
  'moderations',
  'files',
  'batches',
  'services',
]

const ADMIN_OPERATION_LABEL_OVERRIDES: Readonly<Record<string, string>> = {
  responses: 'Responses (responses)',
  messages: 'Messages (messages)',
  gemini: 'Gemini (gemini)',
  rerank: '重排检索 (rerank)',
  images: '图片生成 (images)',
  image_edits: '图片编辑 (image_edits)',
  transcription: '语音转写 (transcription)',
  files: '文件处理 (files)',
}

export function operationModality(
  operation: PricingOperation
): OperationModality {
  return sharedOperationModality(operation)
}

export function operationLabel(operation: PricingOperation): string {
  return formatOperationLabel(operation, {
    wildcardLabel: '全部操作 (*)',
    overrides: ADMIN_OPERATION_LABEL_OVERRIDES,
  })
}

export const OPERATION_OPTIONS: readonly OperationOption[] =
  ADMIN_OPERATION_ORDER.map((value) => ({
    value,
    label: operationLabel(value),
    modality: operationModality(value),
  }))

export const SIMULATOR_OPERATIONS: readonly (OperationOption & {
  readonly value: Operation
})[] = OPERATION_OPTIONS.filter(
  (item): item is OperationOption & { readonly value: Operation } =>
    item.value !== '*'
)

const ADMIN_DIMENSION_LABEL_OVERRIDES: Readonly<Record<string, string>> = {
  cached_input_tokens: '缓存命中',
  cache_write_tokens: '缓存写入基础价',
  cache_write_5m_tokens: '5m 缓存写入',
  cache_write_1h_tokens: '1h 缓存写入',
  cache_write_12h_tokens: '12h 缓存写入',
  reasoning_tokens: '思考 Token',
  images: '图片张数',
  video_seconds: '视频时长（秒）',
  audio_seconds: '音频时长（秒）',
  video_ms: '视频时长（毫秒）',
  audio_ms: '音频时长（毫秒）',
  music_ms: '音乐时长（毫秒）',
  characters: '字符数',
  requests: '请求次数',
  search_units: '检索单元',
  pages: '页数',
  file_search_calls: '文件搜索',
  formula: '公式计算',
  input_cost: '输入费用',
  output_cost: '输出费用',
  cache_cost: '缓存费用',
  base_fee: '起步费',
  supplier_cost: '上游基准成本',
}

const ADMIN_DIMENSION_UNIT_OVERRIDES: Readonly<Record<string, string>> = {
  characters: '1M 字符',
  video_ms: '毫秒',
  audio_ms: '毫秒',
  music_ms: '毫秒',
}

export function dimensionLabel(dim: string): string {
  return formatDimensionLabel(dim, ADMIN_DIMENSION_LABEL_OVERRIDES)
}

export function dimensionUnitLabel(dim: string): string {
  return formatDimensionUnit(dim, { overrides: ADMIN_DIMENSION_UNIT_OVERRIDES })
}

export function parsePositiveRationalInput(raw: string): Rational {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('请填写正数或分数（例如 7.25 或 100/725）')
  }
  const exact = parseRateInput(trimmed)
  if (exact.numerator <= 0n || exact.denominator <= 0n) {
    throw new Error('数值必须大于 0')
  }
  return formatRational(exact)
}

export function parseNonNegativeRationalInput(raw: string): Rational {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('请填写非负数字或分数')
  }
  const exact = parseRateInput(trimmed)
  if (exact.numerator < 0n || exact.denominator <= 0n) {
    throw new Error('数值不能为负数')
  }
  return formatRational(exact)
}

export function formatRationalDisplay(
  numerator: string,
  denominator: string
): { exact: string; decimal: string; fraction: string } {
  const reduced = reduceRational(BigInt(numerator), BigInt(denominator))
  const exact = formatDecimalRational(reduced)
  const fraction = `${reduced.numerator.toString()}/${reduced.denominator.toString()}`
  const approxNum = Number(reduced.numerator) / Number(reduced.denominator)
  const decimal = Number.isFinite(approxNum)
    ? approxNum.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
    : exact
  return { exact, decimal, fraction }
}

export function displayRateToAtomRational(
  raw: string,
  currency: string,
  perMillion: boolean,
  registry?: CurrencyRegistry
): Rational {
  const decimalsMap = buildDecimalsMap(registry)
  const trimmed = raw.trim()
  return perMillion
    ? perMillionRateToAtomRational(trimmed, currency, decimalsMap)
    : perUnitRateToAtomRational(trimmed, currency, decimalsMap)
}

export function formatAtomRateForDisplay(
  rate: Rational | undefined,
  dim: string,
  currency: string,
  registry?: CurrencyRegistry
): string {
  if (!rate) return '—'
  return formatAtomRationalRate(rate, dim, currency, {
    registry,
    unitOverrides: ADMIN_DIMENSION_UNIT_OVERRIDES,
  })
}

export function summarizePriceVersion(
  version: PriceVersionView,
  registry?: CurrencyRegistry
): string[] {
  const lines: string[] = []
  const formula = version.pricing_spec.formula
  if (formula) {
    const firstLine = formula.expr.trim().replace(/\s+/g, ' ')
    const snippet =
      firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine
    lines.push(
      `${formula.mode === 'cost_plus' ? '成本加成' : '公式'}: ${snippet}`
    )
    if (formula.display_summary) {
      const parts: string[] = []
      if (formula.display_summary.prompt) {
        parts.push(
          `输入 ${formatRateWithCurrency(formula.display_summary.prompt, version.currency, '1M', registry)}`
        )
      }
      if (formula.display_summary.completion) {
        parts.push(
          `输出 ${formatRateWithCurrency(formula.display_summary.completion, version.currency, '1M', registry)}`
        )
      }
      if (parts.length > 0) {
        lines.push(`展示价: ${parts.join(' / ')}`)
      }
    }
    if (formula.custom_extractors && formula.custom_extractors.length > 0) {
      lines.push(
        `自定义指标 ${formula.custom_extractors.length} 项 (${formula.custom_extractors.map((ext) => ext.name).join(', ')})`
      )
    }
    if (formula.reserve_expr) {
      lines.push('已配置显式预扣表达式')
    }
    return lines
  }
  for (const [dim, rate] of Object.entries(version.rates)) {
    if (!rate) continue
    lines.push(
      `${dimensionLabel(dim)}: ${formatAtomRateForDisplay(rate, dim, version.currency, registry)}`
    )
  }
  if (version.pricing_spec.reasoning_rate) {
    lines.push(
      `思考 Token: ${formatAtomRateForDisplay(version.pricing_spec.reasoning_rate, 'reasoning_tokens', version.currency, registry)}`
    )
  }
  if (version.pricing_spec.matrix && version.pricing_spec.matrix.length > 0) {
    const first = version.pricing_spec.matrix[0]
    const firstAttrs = Object.entries(first.match)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(', ')
    const firstDim = Object.keys(first.rates)[0] as Dimension | undefined
    const sample =
      firstDim && first.rates[firstDim]
        ? formatAtomRateForDisplay(
            first.rates[firstDim],
            firstDim,
            version.currency,
            registry
          )
        : ''
    lines.push(
      `属性矩阵 ${version.pricing_spec.matrix.length} 项（如 ${firstAttrs}${sample ? ` → ${sample}` : ''}）`
    )
  }
  if (
    version.pricing_spec.cliff &&
    version.pricing_spec.cliff.tiers.length > 0
  ) {
    lines.push(
      `阶梯计价 ${version.pricing_spec.cliff.tiers.length} 档（按 ${version.pricing_spec.cliff.driver.map(dimensionLabel).join('+')}）`
    )
  }
  return lines.length > 0 ? lines : ['—']
}

export const TIMEZONE_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'Asia/Shanghai', label: '北京时间 (Asia/Shanghai)' },
  { value: 'UTC', label: '协调世界时 (UTC)' },
  { value: 'America/New_York', label: '美东时间 (America/New_York)' },
  { value: 'America/Los_Angeles', label: '美西时间 (America/Los_Angeles)' },
  { value: 'Europe/London', label: '伦敦时间 (Europe/London)' },
  { value: 'Asia/Tokyo', label: '东京时间 (Asia/Tokyo)' },
  { value: 'Asia/Singapore', label: '新加坡时间 (Asia/Singapore)' },
]

export function parseTimeToMinute(raw: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(raw.trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour === 24 && minute === 0) return 1440
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return hour * 60 + minute
}

export function splitTimeWindow(input: {
  timezone: string
  startTime: string
  endTime: string
  daysOfWeek?: readonly number[]
}): TimeWindow[] {
  const startMin = parseTimeToMinute(input.startTime)
  const endMin = parseTimeToMinute(input.endTime)
  if (startMin === null || endMin === null || startMin === 1440) {
    throw new Error('请填写有效的 HH:MM 起止时间')
  }
  if (startMin === endMin) {
    throw new Error('开始时间与结束时间不能相同')
  }
  const normalizedDays =
    input.daysOfWeek &&
    input.daysOfWeek.length > 0 &&
    input.daysOfWeek.length < 7
      ? [...new Set(input.daysOfWeek)].sort((a, b) => a - b)
      : undefined

  if (startMin < endMin) {
    return [
      {
        timezone: input.timezone,
        ...(normalizedDays ? { days_of_week: normalizedDays } : {}),
        start_minute: startMin,
        end_minute: endMin,
      },
    ]
  }

  if (endMin === 0) {
    return [
      {
        timezone: input.timezone,
        ...(normalizedDays ? { days_of_week: normalizedDays } : {}),
        start_minute: startMin,
        end_minute: 1440,
      },
    ]
  }

  const shiftedDays = normalizedDays
    ? [...new Set(normalizedDays.map((day) => (day + 1) % 7))].sort(
        (a, b) => a - b
      )
    : undefined

  return [
    {
      timezone: input.timezone,
      ...(normalizedDays ? { days_of_week: normalizedDays } : {}),
      start_minute: startMin,
      end_minute: 1440,
    },
    {
      timezone: input.timezone,
      ...(shiftedDays ? { days_of_week: shiftedDays } : {}),
      start_minute: 0,
      end_minute: endMin,
    },
  ]
}

const ADMIN_TIME_WINDOW_OPTIONS = {
  everydayLabel: '每日',
  collapseCommonGroups: false,
  daySeparator: '/',
  timezonePosition: 'prefix',
} as const

export function formatTimeWindowLabel(window: TimeWindow): string {
  return formatTimeWindow(window, ADMIN_TIME_WINDOW_OPTIONS)
}

export function formatTimeWindowsSummary(
  windows: readonly TimeWindow[]
): string {
  return formatSharedTimeWindowsSummary(windows, ADMIN_TIME_WINDOW_OPTIONS)
}

export type NegativeMarginDetails = {
  customer_currency: string
  supplier_currency: string
  customer_atoms: string
  supplier_atoms: string
  normalized_supplier_atoms: string | null
  supplier_usd_atoms: string | null
  gross_margin_atoms: string | null
  margin_bps: string | null
}

export function parseNegativeMarginDetails(
  details: Record<string, unknown> | undefined
): NegativeMarginDetails | null {
  if (!details) return null
  if (
    typeof details.customer_currency !== 'string' ||
    typeof details.supplier_currency !== 'string' ||
    typeof details.customer_atoms !== 'string' ||
    typeof details.supplier_atoms !== 'string'
  ) {
    return null
  }
  return {
    customer_currency: details.customer_currency,
    supplier_currency: details.supplier_currency,
    customer_atoms: details.customer_atoms,
    supplier_atoms: details.supplier_atoms,
    normalized_supplier_atoms:
      typeof details.normalized_supplier_atoms === 'string'
        ? details.normalized_supplier_atoms
        : null,
    supplier_usd_atoms:
      typeof details.supplier_usd_atoms === 'string'
        ? details.supplier_usd_atoms
        : null,
    gross_margin_atoms:
      typeof details.gross_margin_atoms === 'string'
        ? details.gross_margin_atoms
        : null,
    margin_bps:
      typeof details.margin_bps === 'string' ? details.margin_bps : null,
  }
}

export function buildBeijingPresetIso(
  hour: number,
  minute = 0,
  now: Date = new Date()
): string {
  const beijingMs = now.getTime() + 8 * 3_600_000
  const datePart = new Date(beijingMs).toISOString().slice(0, 10)
  const hh = String(hour).padStart(2, '0')
  const mm = String(minute).padStart(2, '0')
  return `${datePart}T${hh}:${mm}:00+08:00`
}
