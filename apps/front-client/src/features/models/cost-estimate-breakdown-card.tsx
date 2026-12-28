import {
  currencyBadgeLabel,
  type CurrencyCatalog,
} from '@gateway/console-ui/lib/money'
import { Badge } from '@gateway/console-ui/ui/badge'
import { type SettlementCurrency } from '@gateway/kernel'
import { type CostEstimateResult } from './model-pricing-estimate'

export type CostEstimateBreakdownCardProps = {
  estimate: CostEstimateResult
  orgCurrency: SettlementCurrency
  currencies?: CurrencyCatalog
}

export function CostEstimateBreakdownCard({
  estimate,
  orgCurrency,
  currencies,
}: CostEstimateBreakdownCardProps) {
  return (
    <div className='space-y-2.5 rounded-lg border bg-muted/30 p-4'>
      <div className='flex flex-wrap items-baseline justify-between gap-2'>
        <div className='space-y-0.5'>
          <div className='text-xs text-muted-foreground'>
            预估费用（{currencyBadgeLabel(estimate.currency, currencies)}）
          </div>
          {estimate.currency !== orgCurrency && (
            <div className='text-[11px] text-muted-foreground'>
              按价卡原生币种计算，实际扣费将折算为 {orgCurrency}
            </div>
          )}
        </div>
        <div className='text-right'>
          <output
            data-testid='cost-estimate-total'
            className={
              estimate.formulaUnavailableReason
                ? 'block text-sm font-medium text-muted-foreground'
                : 'block font-mono text-2xl font-semibold'
            }
          >
            {estimate.formattedTotal}
          </output>
          {estimate.formattedSavings && (
            <div className='flex items-center justify-end gap-1.5 text-xs'>
              <span className='font-mono text-muted-foreground line-through'>
                {estimate.formattedPreModifier}
              </span>
              <Badge className='h-4 bg-emerald-600 px-1.5 text-[10px] text-white hover:bg-emerald-600'>
                省 {estimate.formattedSavings}
              </Badge>
            </div>
          )}
        </div>
      </div>

      {estimate.formulaUnavailableReason && (
        <p className='text-xs text-muted-foreground'>
          {estimate.formulaUnavailableReason}
        </p>
      )}

      {(estimate.matchedCliffMinDriver !== null ||
        estimate.clampedBy !== null) && (
        <div className='flex flex-wrap gap-1.5'>
          {estimate.matchedCliffMinDriver !== null && (
            <Badge variant='secondary' className='font-mono text-[11px]'>
              命中阶梯档位：≥{' '}
              {BigInt(estimate.matchedCliffMinDriver).toLocaleString('zh-CN')}
            </Badge>
          )}
          {estimate.clampedBy === 'MIN_CHARGE' && (
            <Badge variant='outline' className='text-[11px]'>
              已触发单笔保底计费
            </Badge>
          )}
          {estimate.clampedBy === 'MAX_CHARGE' && (
            <Badge variant='outline' className='text-[11px]'>
              已触达单笔封顶计费
            </Badge>
          )}
        </div>
      )}

      {estimate.breakdown.length > 0 && (
        <div className='space-y-1 border-t pt-2 text-xs'>
          {estimate.breakdown.map((item) => (
            <div
              key={item.dimension}
              className='flex flex-wrap items-baseline justify-between gap-2'
            >
              <span className='text-muted-foreground'>
                {item.label}（
                {item.quantizedQuantity !== item.rawQuantity
                  ? `${item.rawQuantity} → 量化 ${item.quantizedQuantity}`
                  : item.rawQuantity}
                ）
              </span>
              <span className='font-mono'>{item.formatted}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
