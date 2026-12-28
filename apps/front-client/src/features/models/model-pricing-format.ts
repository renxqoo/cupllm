import { type AttrValue } from '@gateway/ai/values'
import { type CurrencyCatalog } from '@gateway/console-ui/lib/money'
import {
  BASE_DIMENSION_LABELS,
  formatAtomRationalRate as formatSharedAtomRationalRate,
  formatDimensionLabel,
  formatDimensionUnit,
  formatTimeWindow as formatSharedTimeWindow,
  isDecimalUsageDimension,
  isPerMillionDimension,
} from '@gateway/console-ui/lib/pricing-format'
import { type Quantizer, type Rational, type TimeWindow } from '@gateway/kernel'
import {
  type PricingBasis,
  type PublicTimeWindowModifierView,
} from '@/api/marketplace'
import {
  formatOperationLabel,
  localizedOperationLabels,
} from '@/lib/operations'

export { isDecimalUsageDimension, isPerMillionDimension }

export const dimensionLabels = BASE_DIMENSION_LABELS

export const operationLabels: Record<string, string> = {
  '*': '通用 (*)',
  ...localizedOperationLabels,
}

export const attrKeyLabels: Record<string, string> = {
  size: '尺寸',
  image_size_tier: '尺寸档位',
  quality: '画质',
  background: '背景',
  style: '风格',
  resolution: '分辨率',
  mode: '模式',
  aspect_ratio: '画幅',
  has_audio: '音频',
  response_format: '返回格式',
  voice: '音色',
}

export const basisLabels: Record<PricingBasis, string> = {
  PROVIDER_USAGE: '按实际用量',
  INPUT_CHARACTERS: '按输入字符',
  REQUEST_COMPLETION: '按完成次数',
}

export function dimensionUnitSuffix(dimension: string): string {
  return formatDimensionUnit(dimension)
}

export function dimensionLabel(dimension: string): string {
  return formatDimensionLabel(dimension)
}

export function operationLabel(operation: string): string {
  return formatOperationLabel(operation)
}

export function attrKeyLabel(key: string): string {
  return Object.hasOwn(attrKeyLabels, key) ? attrKeyLabels[key]! : key
}

export function formatAttrValue(key: string, value: AttrValue): string {
  if (key === 'has_audio' && typeof value === 'boolean') {
    return value ? '带音频' : '静音'
  }
  if (typeof value === 'boolean') return value ? '是' : '否'
  return String(value)
}

export function formatMatrixMatchLabel(
  match: Record<string, AttrValue>
): string {
  const entries = Object.entries(match)
  if (entries.length === 0) return '默认规格'
  return entries
    .map(([key, value]) => {
      if (key === 'has_audio' && typeof value === 'boolean') {
        return formatAttrValue(key, value)
      }
      return `${attrKeyLabel(key)}: ${formatAttrValue(key, value)}`
    })
    .join(' · ')
}

export function formatQuantizer(
  quantizer: Quantizer | undefined,
  dimension?: string
): string | null {
  if (!quantizer) return null
  const parts: string[] = []
  const unit = dimension ? dimensionUnitSuffix(dimension) : ''
  const unitText = unit && unit !== '1M' && unit !== '单位' ? unit : ''
  if (quantizer.min_units) parts.push(`起算 ${quantizer.min_units}${unitText}`)
  if (quantizer.step) parts.push(`步长 ${quantizer.step}${unitText}`)
  return parts.length > 0 ? parts.join(' · ') : null
}

export function formatTimeWindow(tw: TimeWindow): string {
  return formatSharedTimeWindow(tw)
}

export function formatModifierMultiplier(
  mod: Pick<
    PublicTimeWindowModifierView,
    'kind' | 'multiplier_numerator' | 'multiplier_denominator'
  >
): string {
  if (mod.kind === 'EXACT_RATE_CARD') return '专用价卡'
  if (!mod.multiplier_numerator || !mod.multiplier_denominator)
    return '调价规则'
  const num = Number(mod.multiplier_numerator)
  const den = Number(mod.multiplier_denominator)
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) {
    return `${mod.multiplier_numerator}/${mod.multiplier_denominator}x`
  }
  const ratio = num / den
  const ratioText = Number(ratio.toFixed(4)).toString()
  if (ratio > 0 && ratio < 1) {
    const discountFold = Number((ratio * 10).toFixed(2)).toString()
    return `${ratioText}x（${discountFold} 折）`
  }
  if (ratio > 1) {
    const pct = Number(((ratio - 1) * 100).toFixed(1)).toString()
    return `${ratioText}x（上浮 ${pct}%）`
  }
  return `${ratioText}x`
}

export function formatAtomRationalRate(
  rate: Rational,
  dimension: string,
  currency: string,
  currencies?: CurrencyCatalog
): string {
  return formatSharedAtomRationalRate(rate, dimension, currency, {
    registry: currencies,
  })
}
