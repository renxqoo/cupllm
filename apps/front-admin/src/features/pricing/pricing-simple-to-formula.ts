import { type Dimension } from '@gateway/ai/values'
import { type PricingOperation } from '@/api/pricing'
import { operationModality } from '@/lib/pricing'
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
  const dims =
    cliffDriver && cliffDriver.length > 0 ? cliffDriver : ['input_tokens']
  return dims.length === 1 ? dims[0]! : `(${dims.join(' + ')})`
}

function buildCliffIfExpr(
  rows: readonly CliffRow[],
  driverExpr: string,
  pickRate: (row: CliffRow) => string
): string | null {
  const entries = rows
    .map((row, idx) => ({
      threshold: idx === 0 ? 0 : Number(row.minDriver.trim() || '0'),
      thresholdStr: idx === 0 ? '0' : row.minDriver.trim() || '0',
      rate: pickRate(row).trim(),
    }))
    .filter((item) => item.rate.length > 0 && Number.isFinite(item.threshold))
    .sort((a, b) => a.threshold - b.threshold)
  if (entries.length === 0) return null
  let expr = entries[0]!.rate
  for (let i = 1; i < entries.length; i++) {
    const cur = entries[i]!
    expr = `if(${driverExpr} >= ${cur.thresholdStr}, ${cur.rate}, ${expr})`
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
  inRateExpr: string | null,
  cacheRateExpr: string | null,
  write5mRate: string,
  write1hRate: string
) {
  const add = (dimension: Dimension, rate: string | null) => {
    if (rate) terms.push(`${dimension} / 1e6 * ${rate}`)
  }
  add('cached_input_tokens', cacheRateExpr || inRateExpr)
  if (!write5mRate && !write1hRate) {
    add('cache_write_tokens', inRateExpr)
    return
  }
  add('cache_write_5m_tokens', write5mRate || inRateExpr)
  add('cache_write_1h_tokens', write1hRate || inRateExpr)
}

export function convertSimpleValuesToFormula(input: {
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
}): FormulaFormState {
  const modality = operationModality(input.operation)
  const terms: string[] = []
  let displayPrompt = ''
  let displayCompletion = ''

  if (modality === 'text') {
    const tf = input.textFields
    const globalReasoning = tf.textReasoning.trim()
    const cachesPrompts =
      input.operation !== 'embeddings' && input.operation !== 'rerank'
    const appendCache = (inRate: string | null, cacheRate: string | null) =>
      appendCacheTerms(
        terms,
        cachesPrompts ? inRate : null,
        cacheRate,
        tf.textCacheWrite5m.trim(),
        tf.textCacheWrite1h.trim()
      )
    if (input.cliffEnabled && input.cliffRows.length >= 2) {
      const driverExpr = buildCliffDriverExpr(input.cliffDriver)
      const inputRate = (row: CliffRow) =>
        row.input.trim() || tf.textInput.trim()
      const outputRate = (row: CliffRow) =>
        row.output.trim() || tf.textOutput.trim()
      const inRateExpr = buildCliffIfExpr(
        input.cliffRows,
        driverExpr,
        inputRate
      )
      const outRateExpr = buildCliffIfExpr(
        input.cliffRows,
        driverExpr,
        outputRate
      )
      const cacheRateExpr = buildCliffIfExpr(
        input.cliffRows,
        driverExpr,
        (r) =>
          r.cacheRead.trim() ||
          tf.textCacheRead.trim() ||
          (cachesPrompts ? inputRate(r) : '')
      )
      const hasCliffReasoning = input.cliffRows.some(
        (r) => r.reasoning.trim().length > 0
      )
      const reasoningRateExpr = hasCliffReasoning
        ? buildCliffIfExpr(
            input.cliffRows,
            driverExpr,
            (r) => r.reasoning.trim() || globalReasoning || outputRate(r)
          )
        : globalReasoning || null
      if (inRateExpr) {
        terms.push(`input_tokens / 1e6 * ${inRateExpr}`)
        displayPrompt = input.cliffRows[0]?.input.trim() ?? ''
      }
      if (outRateExpr) {
        displayCompletion = input.cliffRows[0]?.output.trim() ?? ''
      }
      appendOutputAndReasoningTerms(terms, outRateExpr, reasoningRateExpr)
      appendCache(inRateExpr, cacheRateExpr)
    } else {
      const inRate = tf.textInput.trim()
      const outRate = tf.textOutput.trim()
      if (inRate) {
        terms.push(`input_tokens / 1e6 * ${inRate}`)
        displayPrompt = inRate
      }
      if (outRate) {
        displayCompletion = outRate
      }
      appendOutputAndReasoningTerms(
        terms,
        outRate || null,
        globalReasoning || null
      )
      appendCache(inRate || null, tf.textCacheRead.trim() || null)
    }
    if (input.operation === 'rerank' && tf.searchUnitRate.trim()) {
      terms.push(`search_units * ${tf.searchUnitRate.trim()}`)
    }
    for (const row of input.extraRates ?? []) {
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
