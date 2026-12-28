import { type Dimension } from '@gateway/ai/values'
import { type CurrencyCatalog } from '@gateway/console-ui/lib/money'
import { SectionCard } from '@gateway/console-ui/page/section-card'
import { Badge } from '@gateway/console-ui/ui/badge'
import { Button } from '@gateway/console-ui/ui/button'
import { Input } from '@gateway/console-ui/ui/input'
import { Label } from '@gateway/console-ui/ui/label'
import { type SettlementCurrency } from '@gateway/kernel'
import { Sparkles } from 'lucide-react'
import { type MarketplaceModelPricing } from '@/api/marketplace'
import { CostEstimateBreakdownCard } from './cost-estimate-breakdown-card'
import {
  dimensionLabel,
  formatMatrixMatchLabel,
  formatModifierMultiplier,
  formatQuantizer,
  isDecimalUsageDimension,
  operationLabel,
} from './model-pricing-format'
import { useModelCostEstimate } from './use-model-cost-estimate'

type ModelCostEstimateProps = {
  pricing: MarketplaceModelPricing | null
  orgCurrency: SettlementCurrency
  currencies?: CurrencyCatalog
  modelPublicId?: string
}

export function ModelCostEstimate({
  pricing,
  orgCurrency,
  currencies,
  modelPublicId,
}: ModelCostEstimateProps) {
  const {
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
    hasTextPreset,
    hasVideoPreset,
    hasImagePreset,
    setSelectedCardId,
    setMatrixIndex,
    setSelectedModifierId,
    setQuantity,
    patchQuantities,
  } = useModelCostEstimate({
    pricing,
    orgCurrency,
    currencies,
    modelPublicId,
  })

  return (
    <SectionCard
      title='费用估算器'
      description={
        activeCard
          ? `实时按 ${operationLabel(activeCard.operation)} 生效规则估算推理费用（含阶梯、规格矩阵、起算量化与峰谷折扣）。`
          : '该模型暂未发布计费价卡，无法进行费用估算。'
      }
    >
      {!activeCard || !estimate ? (
        <p className='text-sm text-muted-foreground'>暂无可估算的定价规则。</p>
      ) : (
        <div className='space-y-4'>
          {cards.length > 1 && (
            <div className='space-y-1.5'>
              <div className='text-xs font-medium text-muted-foreground'>
                选择估算操作 / 价卡
              </div>
              <div
                className='flex flex-wrap gap-1.5'
                role='group'
                aria-label='选择估算价卡'
              >
                {cards.map((card) => {
                  const selected = card.id === activeCard.id
                  return (
                    <Button
                      key={card.id}
                      type='button'
                      size='sm'
                      variant={selected ? 'default' : 'outline'}
                      aria-pressed={selected}
                      onClick={() => setSelectedCardId(card.id)}
                    >
                      {operationLabel(card.operation)} · {card.currency}
                    </Button>
                  )
                })}
              </div>
            </div>
          )}

          {matrix.length > 0 && (
            <div className='space-y-1.5'>
              <div className='text-xs font-medium text-muted-foreground'>
                选择规格矩阵档位
              </div>
              <div
                className='flex flex-wrap gap-1.5'
                role='group'
                aria-label='规格矩阵档位'
              >
                {matrix.map((entry, idx) => {
                  const selected = idx === activeMatrixIndex
                  return (
                    <Button
                      key={idx}
                      type='button'
                      size='sm'
                      variant={selected ? 'default' : 'outline'}
                      aria-pressed={selected}
                      onClick={() => setMatrixIndex(activeCard.id, idx)}
                    >
                      {formatMatrixMatchLabel(entry.match)}
                    </Button>
                  )
                })}
              </div>
            </div>
          )}

          {applicableModifiers.length > 0 && (
            <div className='space-y-1.5'>
              <div className='text-xs font-medium text-muted-foreground'>
                峰谷时段切换
              </div>
              <div
                className='flex flex-wrap gap-1.5'
                role='group'
                aria-label='峰谷时段切换'
              >
                <Button
                  type='button'
                  size='sm'
                  variant={activeModifier === null ? 'default' : 'outline'}
                  aria-pressed={activeModifier === null}
                  onClick={() => setSelectedModifierId('PEAK')}
                >
                  标准价（高峰）
                </Button>
                {applicableModifiers.map((mod) => {
                  const selected = activeModifier?.id === mod.id
                  return (
                    <Button
                      key={mod.id}
                      type='button'
                      size='sm'
                      variant={selected ? 'default' : 'outline'}
                      aria-pressed={selected}
                      onClick={() => setSelectedModifierId(mod.id)}
                      className='gap-1.5'
                    >
                      {mod.active_now && <Sparkles className='size-3.5' />}
                      <span>
                        {mod.name} · {formatModifierMultiplier(mod)}
                      </span>
                      {mod.active_now && (
                        <Badge
                          variant={selected ? 'secondary' : 'outline'}
                          className='h-4 px-1 text-[10px]'
                        >
                          当前生效
                        </Badge>
                      )}
                    </Button>
                  )
                })}
              </div>
            </div>
          )}

          <div className='grid gap-3 sm:grid-cols-2'>
            {inputDimensions.map((dim) => {
              const q =
                dim !== 'reasoning_tokens'
                  ? activeQuantizers[dim as Dimension]
                  : undefined
              const qHint = formatQuantizer(q, dim)
              return (
                <div className='grid gap-1.5' key={dim}>
                  <Label
                    htmlFor={`est-${dim}`}
                    className='flex items-center justify-between gap-1'
                  >
                    <span>{dimensionLabel(dim)}</span>
                    {qHint && (
                      <span className='font-mono text-[11px] font-normal text-muted-foreground'>
                        {qHint}
                      </span>
                    )}
                  </Label>
                  <Input
                    id={`est-${dim}`}
                    inputMode={
                      isDecimalUsageDimension(dim) ? 'decimal' : 'numeric'
                    }
                    value={effectiveUsage[dim] ?? '0'}
                    onChange={(event) => setQuantity(dim, event.target.value)}
                  />
                </div>
              )
            })}
          </div>

          {(hasTextPreset || hasVideoPreset || hasImagePreset) && (
            <div className='flex flex-wrap items-center gap-1.5 text-xs'>
              <span className='text-muted-foreground'>快捷填充：</span>
              {hasTextPreset && (
                <>
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    className='h-7 px-2 text-xs'
                    onClick={() =>
                      patchQuantities({
                        input_tokens: '10000',
                        output_tokens: '2000',
                      })
                    }
                  >
                    10K / 2K
                  </Button>
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    className='h-7 px-2 text-xs'
                    onClick={() =>
                      patchQuantities({
                        input_tokens: '100000',
                        output_tokens: '20000',
                      })
                    }
                  >
                    100K / 20K
                  </Button>
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    className='h-7 px-2 text-xs'
                    onClick={() =>
                      patchQuantities({
                        input_tokens: '200000',
                        output_tokens: '40000',
                      })
                    }
                  >
                    200K / 40K
                  </Button>
                </>
              )}
              {hasVideoPreset &&
                ['3', '5', '10', '30'].map((sec) => (
                  <Button
                    key={sec}
                    type='button'
                    size='sm'
                    variant='outline'
                    className='h-7 px-2 text-xs'
                    onClick={() => patchQuantities({ video_seconds: sec })}
                  >
                    {sec} 秒
                  </Button>
                ))}
              {hasImagePreset &&
                ['1', '4', '10'].map((count) => (
                  <Button
                    key={count}
                    type='button'
                    size='sm'
                    variant='outline'
                    className='h-7 px-2 text-xs'
                    onClick={() => patchQuantities({ images: count })}
                  >
                    {count} 张
                  </Button>
                ))}
            </div>
          )}

          <CostEstimateBreakdownCard
            estimate={estimate}
            orgCurrency={orgCurrency}
            currencies={currencies}
          />
        </div>
      )}
    </SectionCard>
  )
}
