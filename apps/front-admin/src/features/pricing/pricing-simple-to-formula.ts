import { type Dimension } from '@gateway/ai/values'
import { type CurrencyRegistry } from '@gateway/console-ui/lib/money'
import { type PricingOperation } from '@/api/pricing'
import { atomRationalToDisplayRate, operationModality } from '@/lib/pricing'
import {
  type ExtraRateRow,
  type FormulaFormState,
  type SimpleTextFieldsLike,
} from './pricing-formula-catalog'
import {
  type ImageMatrixRow,
  type MediaMatrixRow,
} from './pricing-version-media-fields'
import { type CliffRow } from './pricing-version-text-fields'

function wrapMinMax(
  expr: string,
  minCharge: string,
  maxCharge: string
): string {
  const minStr = minCharge.trim()
  const maxStr = maxCharge.trim()
  if (minStr && maxStr) return `clamp(${expr}, ${minStr}, ${maxStr})`
  if (minStr) return `max(${minStr}, ${expr})`
  if (maxStr) return `min(${maxStr}, ${expr})`
  return expr
}

function buildAttrCondition(parts: readonly string[]): string {
  return parts.length > 0 ? parts.join(' && ') : 'true'
}

function buildCliffDriverExpr(
  cliffDriver: readonly Dimension[] | undefined
): string {
  if (!cliffDriver?.length) return 'input_tokens'
  const dims = cliffDriver.includes('cache_write_tokens')
    ? cliffDriver.filter(
        (dim) =>
          dim !== 'cache_write_5m_tokens' && dim !== 'cache_write_1h_tokens'
      )
    : cliffDriver
  return dims.length === 1 ? dims[0]! : `(${dims.join(' + ')})`
}

type SimpleFormulaInput = {
  currency: string
  initialCurrency?: string
  registry?: CurrencyRegistry
  operation: PricingOperation
  textFields: SimpleTextFieldsLike
  extraRates?: readonly ExtraRateRow[]
  cliffEnabled: boolean
  cliffDriver?: readonly Dimension[]
  cliffRows: readonly CliffRow[]
  imageBillingMode: 'per_image' | 'image_tokens'
  imageBaseRate: string
  imageInputTokenRate: string
  imageOutputTokenRate: string
  imageMatrix: readonly ImageMatrixRow[]
  mediaDim: Dimension
  mediaBaseRate: string
  quantizerMinUnits: string
  quantizerStep: string
  mediaMatrix: readonly MediaMatrixRow[]
}

function buildTextTiers(input: SimpleFormulaInput) {
  const tf = input.textFields
  const extras = new Map<Dimension, string>()
  for (const row of input.extraRates ?? []) {
    if (row.rate.trim()) extras.set(row.dimension, row.rate.trim())
  }
  const rows =
    input.cliffEnabled && input.cliffRows.length ? input.cliffRows : [undefined]
  const preserve =
    !input.initialCurrency || input.initialCurrency === input.currency
  return rows
    .map((row, idx) => {
      const inputRate = row?.input.trim() || tf.textInput.trim()
      const writeRate = (dimension: Dimension) =>
        atomRationalToDisplayRate(
          preserve ? row?.preservedRates?.[dimension] : undefined,
          input.currency,
          true,
          input.registry
        ) ||
        extras.get(dimension) ||
        ''
      return {
        minDriver: idx === 0 ? '0' : row?.minDriver.trim() || '0',
        input: inputRate,
        output: row?.output.trim() || tf.textOutput.trim(),
        reasoning: row?.reasoning.trim() || tf.textReasoning.trim(),
        cacheRead:
          row?.cacheRead.trim() || tf.textCacheRead.trim() || inputRate,
        standard: writeRate('cache_write_tokens') || inputRate,
        write12h: writeRate('cache_write_12h_tokens'),
        write5m:
          writeRate('cache_write_5m_tokens') || tf.textCacheWrite5m.trim(),
        write1h:
          writeRate('cache_write_1h_tokens') || tf.textCacheWrite1h.trim(),
      }
    })
    .filter((tier) => Number.isFinite(Number(tier.minDriver)))
    .sort((a, b) => Number(a.minDriver) - Number(b.minDriver))
}

type TextTier = ReturnType<typeof buildTextTiers>[number]

function buildCliffIfExpr(
  tiers: readonly TextTier[],
  driverExpr: string,
  pickRate: (tier: TextTier) => string
): string | null {
  const rates = tiers.map(pickRate)
  if (!rates.some(Boolean)) return null
  let expr = rates[0] || '0'
  for (let i = 1; i < rates.length; i++) {
    if (rates[i] === rates[i - 1]) continue
    expr = `if(${driverExpr} >= ${tiers[i]!.minDriver}, ${rates[i] || '0'}, ${expr})`
  }
  return expr
}

function appendOutputAndReasoningTerms(
  terms: string[],
  outRateExpr: string | null,
  reasoningRateExpr: string | null
) {
  if (outRateExpr && reasoningRateExpr) {
    terms.push(
      `max(0, output_tokens - reasoning_tokens) / 1e6 * ${outRateExpr}`
    )
    terms.push(`reasoning_tokens / 1e6 * ${reasoningRateExpr}`)
    return
  }
  if (outRateExpr) {
    terms.push(`output_tokens / 1e6 * ${outRateExpr}`)
  }
  if (reasoningRateExpr) {
    terms.push(`reasoning_tokens / 1e6 * ${reasoningRateExpr}`)
  }
}

function appendCacheTerms(
  terms: string[],
  tiers: readonly TextTier[],
  rateExpr: (pickRate: (tier: TextTier) => string) => string | null
) {
  const add = (quantity: string, pickRate: (tier: TextTier) => string) => {
    const rate = rateExpr(pickRate)
    if (rate) terms.push(`${quantity} / 1e6 * ${rate}`)
  }
  add('cached_input_tokens', (tier) => tier.cacheRead)
  if (tiers.some((tier) => tier.write12h)) {
    add(
      '(cache_write_tokens - cache_write_12h_tokens)',
      (tier) => tier.standard
    )
    add('cache_write_12h_tokens', (tier) => tier.write12h || tier.standard)
  } else if (tiers.some((tier) => tier.write5m || tier.write1h)) {
    add('cache_write_5m_tokens', (tier) => tier.write5m || tier.standard)
    add('cache_write_1h_tokens', (tier) => tier.write1h || tier.standard)
    add('cache_write_12h_tokens', (tier) => tier.standard)
  } else {
    add('cache_write_tokens', (tier) => tier.standard)
  }
}

export function convertSimpleValuesToFormula(
  input: SimpleFormulaInput
): FormulaFormState {
  const modality = operationModality(input.operation)
  const terms: string[] = []
  let displayPrompt = ''
  let displayCompletion = ''

  if (modality === 'text') {
    const tf = input.textFields
    const tiers = buildTextTiers(input)
    const driver = buildCliffDriverExpr(input.cliffDriver)
    const rateExpr = (pickRate: (tier: TextTier) => string) =>
      buildCliffIfExpr(tiers, driver, pickRate)
    const inRate = rateExpr((tier) => tier.input)
    const outRate = rateExpr((tier) => tier.output)
    const reasoningRate = tiers.some((tier) => tier.reasoning)
      ? rateExpr((tier) => tier.reasoning || tier.output)
      : null
    if (inRate) terms.push(`input_tokens / 1e6 * ${inRate}`)
    displayPrompt = tiers[0]!.input
    displayCompletion = tiers[0]!.output
    appendOutputAndReasoningTerms(terms, outRate, reasoningRate)
    appendCacheTerms(terms, tiers, rateExpr)
    if (input.operation === 'rerank' && tf.searchUnitRate.trim()) {
      terms.push(`search_units * ${tf.searchUnitRate.trim()}`)
    }
    for (const row of input.extraRates ?? []) {
      if (
        row.dimension === 'cache_write_tokens' ||
        row.dimension === 'cache_write_5m_tokens' ||
        row.dimension === 'cache_write_1h_tokens' ||
        row.dimension === 'cache_write_12h_tokens'
      )
        continue
      const rate = row.rate.trim()
      if (!rate) continue
      const isPerMillion =
        row.dimension.endsWith('_tokens') || row.dimension === 'characters'
      terms.push(
        isPerMillion
          ? `${row.dimension} / 1e6 * ${rate}`
          : `${row.dimension} * ${rate}`
      )
    }
  } else if (modality === 'image') {
    const qty =
      input.imageBillingMode === 'per_image'
        ? 'images'
        : 'image_output_tokens / 1e6'
    const fallbackRate =
      input.imageBillingMode === 'per_image'
        ? input.imageBaseRate.trim() || '0'
        : input.imageOutputTokenRate.trim() || '0'
    let rateExpr = fallbackRate
    for (let i = input.imageMatrix.length - 1; i >= 0; i--) {
      const row = input.imageMatrix[i]
      if (!row || !row.rate.trim()) continue
      const conds: string[] = []
      if (row.size.trim())
        conds.push(`attrs.size == ${JSON.stringify(row.size.trim())}`)
      if (row.imageSizeTier.trim()) {
        conds.push(
          `attrs.image_size_tier == ${JSON.stringify(row.imageSizeTier.trim())}`
        )
      }
      if (row.quality.trim()) {
        conds.push(`attrs.quality == ${JSON.stringify(row.quality.trim())}`)
      }
      if (row.background.trim()) {
        conds.push(
          `attrs.background == ${JSON.stringify(row.background.trim())}`
        )
      }
      rateExpr = `if(${buildAttrCondition(conds)}, ${row.rate.trim()}, ${rateExpr})`
    }
    if (
      input.imageBillingMode === 'image_tokens' &&
      input.imageInputTokenRate.trim()
    ) {
      terms.push(
        `image_input_tokens / 1e6 * ${input.imageInputTokenRate.trim()}`
      )
    }
    if (rateExpr !== '0') {
      terms.push(`${qty} * ${rateExpr}`)
    }
  } else {
    let qtyExpr: string = input.mediaDim
    if (input.quantizerMinUnits.trim()) {
      qtyExpr = `max(${input.quantizerMinUnits.trim()}, ${qtyExpr})`
    }
    if (input.quantizerStep.trim()) {
      qtyExpr = `ceil_step(${qtyExpr}, ${input.quantizerStep.trim()})`
    }
    if (input.mediaDim === 'characters') {
      qtyExpr = `${qtyExpr} / 1e6`
    }
    let rateExpr = input.mediaBaseRate.trim() || '0'
    for (let i = input.mediaMatrix.length - 1; i >= 0; i--) {
      const row = input.mediaMatrix[i]
      if (!row || !row.rate.trim()) continue
      const conds: string[] = []
      if (row.resolution.trim()) {
        conds.push(
          `attrs.resolution == ${JSON.stringify(row.resolution.trim())}`
        )
      }
      if (row.hasAudio === 'true') conds.push('attrs.has_audio == true')
      if (row.hasAudio === 'false') conds.push('attrs.has_audio == false')
      if (row.aspectRatio.trim()) {
        conds.push(
          `attrs.aspect_ratio == ${JSON.stringify(row.aspectRatio.trim())}`
        )
      }
      if (row.voice.trim()) {
        conds.push(`attrs.voice == ${JSON.stringify(row.voice.trim())}`)
      }
      rateExpr = `if(${buildAttrCondition(conds)}, ${row.rate.trim()}, ${rateExpr})`
    }
    if (rateExpr !== '0') {
      terms.push(`${qtyExpr} * ${rateExpr}`)
    }
  }

  const rawExpr =
    terms.length > 0
      ? terms.join(' + ')
      : 'input_tokens / 1e6 * 2.0 + output_tokens / 1e6 * 8.0'
  const finalExpr = wrapMinMax(
    rawExpr,
    input.textFields.minCharge,
    input.textFields.maxCharge
  )

  return {
    expr: finalExpr,
    reserveExpr: '',
    asyncCalibrate: input.operation === 'videos',
    displayPrompt,
    displayCompletion,
    displayUnitLabel: '',
    customExtractors: [],
  }
}
