import { useMemo, useState } from 'react'
import { type Dimension } from '@gateway/ai/values'
import { type CurrencyCatalog } from '@gateway/console-ui/lib/money'
import { type Rational, type SettlementCurrency } from '@gateway/kernel'
import { type MarketplaceModelPricing } from '@/api/marketplace'
import {
  buildDisplayFallbackCard,
  modifierAppliesToCard,
  sortRateCards,
} from './model-pricing'
import {
  defaultUsageForDimension,
  deriveCardFxAtomRatio,
  estimateRateCardCost,
  getRateCardInputDimensions,
  type RateUsageInputs,
} from './model-pricing-estimate'

export type UseModelCostEstimateParams = {
  pricing: MarketplaceModelPricing | null
  orgCurrency: SettlementCurrency
  currencies?: CurrencyCatalog
  modelPublicId?: string
}

export function useModelCostEstimate({
  pricing,
  orgCurrency,
  currencies,
  modelPublicId,
}: UseModelCostEstimateParams) {
  const cards = useMemo(() => {
    if (pricing?.rate_cards?.length) {
      return sortRateCards(pricing.rate_cards, orgCurrency)
    }
    const fallback = buildDisplayFallbackCard(pricing, currencies)
    return fallback ? [fallback] : []
  }, [pricing, orgCurrency, currencies])

  const [selectedCardId, setSelectedCardId] = useState<string>('')
  const [matrixIndexByCard, setMatrixIndexByCard] = useState<
    Record<string, number>
  >({})
  const [selectedModifierId, setSelectedModifierId] = useState<string>('PEAK')
  const [quantities, setQuantities] = useState<RateUsageInputs>({})

  const activeCard =
    cards.find((card) => card.id === selectedCardId) ?? cards[0] ?? null

  const matrix = activeCard?.pricing_spec.matrix ?? []
  const rawMatrixIdx = activeCard ? (matrixIndexByCard[activeCard.id] ?? 0) : 0
  const activeMatrixIndex =
    matrix.length > 0 ? Math.min(rawMatrixIdx, matrix.length - 1) : null
  const activeMatrixEntry =
    activeMatrixIndex !== null ? matrix[activeMatrixIndex] : undefined

  const applicableModifiers = useMemo(() => {
    if (!activeCard) return []
    return (pricing?.time_window_modifiers ?? []).filter(
      (mod) =>
        mod.kind === 'MULTIPLIER' &&
        Boolean(mod.multiplier_numerator && mod.multiplier_denominator) &&
        modifierAppliesToCard(mod, activeCard)
    )
  }, [pricing, activeCard])

  const activeModifier =
    selectedModifierId !== 'PEAK'
      ? (applicableModifiers.find((mod) => mod.id === selectedModifierId) ??
        null)
      : null

  const inputDimensions = useMemo(
    () =>
      activeCard
        ? getRateCardInputDimensions(activeCard, activeMatrixIndex)
        : [],
    [activeCard, activeMatrixIndex]
  )

  const activeQuantizers = useMemo(
    () => ({
      ...(activeCard?.pricing_spec.quantizers ?? {}),
      ...(activeMatrixEntry?.quantizers ?? {}),
    }),
    [activeCard, activeMatrixEntry]
  )

  const effectiveUsage = useMemo(() => {
    const next: RateUsageInputs = {}
    for (const dim of inputDimensions) {
      const q =
        dim !== 'reasoning_tokens'
          ? activeQuantizers[dim as Dimension]
          : undefined
      next[dim] = quantities[dim] ?? defaultUsageForDimension(dim, q)
    }
    return next
  }, [inputDimensions, quantities, activeQuantizers])

  const fxAtomRatio = useMemo(() => {
    if (!activeCard) return null
    return deriveCardFxAtomRatio(
      activeCard,
      pricing?.customer_rates ?? null,
      orgCurrency,
      currencies,
      pricing?.fx_atom_rates,
      pricing?.display_currency
    )
  }, [activeCard, pricing, orgCurrency, currencies])

  const multiplier = useMemo<Rational | null>(
    () =>
      activeModifier?.multiplier_numerator &&
      activeModifier.multiplier_denominator
        ? {
            numerator: activeModifier.multiplier_numerator,
            denominator: activeModifier.multiplier_denominator,
          }
        : null,
    [activeModifier]
  )

  const estimate = useMemo(() => {
    if (!activeCard) return null
    return estimateRateCardCost({
      card: activeCard,
      usage: effectiveUsage,
      matrixIndex: activeMatrixIndex,
      multiplier,
      fxAtomRatio,
      outputCurrency: fxAtomRatio ? orgCurrency : activeCard.currency,
      currencies,
      modelPublicId,
    })
  }, [
    activeCard,
    effectiveUsage,
    activeMatrixIndex,
    multiplier,
    fxAtomRatio,
    orgCurrency,
    currencies,
    modelPublicId,
  ])

  function setMatrixIndex(cardId: string, idx: number) {
    setMatrixIndexByCard((prev) => ({
      ...prev,
      [cardId]: idx,
    }))
  }

  function setQuantity(dimension: string, value: string) {
    setQuantities((prev) => ({
      ...prev,
      [dimension]: value,
    }))
  }

  function patchQuantities(patch: RateUsageInputs) {
    setQuantities((prev) => ({
      ...prev,
      ...patch,
    }))
  }

  return {
    cards,
    activeCard,
    matrix,
    activeMatrixIndex,
    applicableModifiers,
    activeModifier,
    inputDimensions,
    activeQuantizers,
    effectiveUsage,
    estimate,
    hasTextPreset:
      inputDimensions.includes('input_tokens') &&
      inputDimensions.includes('output_tokens'),
    hasVideoPreset: inputDimensions.includes('video_seconds'),
    hasImagePreset: inputDimensions.includes('images'),
    setSelectedCardId,
    setMatrixIndex,
    setSelectedModifierId,
    setQuantity,
    patchQuantities,
  }
}
