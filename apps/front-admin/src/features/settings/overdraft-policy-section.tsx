import { useQuery } from '@tanstack/react-query'
import { SectionCard } from '@gateway/console-ui/page/section-card'
import { Alert, AlertDescription } from '@gateway/console-ui/ui/alert'
import { Input } from '@gateway/console-ui/ui/input'
import { Label } from '@gateway/console-ui/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@gateway/console-ui/ui/select'
import { type ReservationMode } from '@gateway/kernel'
import { dashboardApi } from '@/api/dashboard'
import { type BillingPolicyModeField } from './billing-policy-helpers'
import { IntegerField, type SectionProps } from './billing-policy-section'
import {
  OVERDRAFT_CURRENCIES,
  type OverdraftForm,
  realizedMarkupBps,
} from './overdraft-helpers'

const MODE_LABELS: Record<ReservationMode, string> = {
  off: '关闭',
  shadow: '仅观察',
  on: '启用',
}

function ModeField({
  field,
  label,
  hint,
  value,
  onChange,
}: SectionProps & {
  field: BillingPolicyModeField
  label: string
  hint: string
}) {
  const id = `st-${field}`
  return (
    <div className='grid gap-1.5'>
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value[field]}
        onValueChange={(mode) =>
          onChange({ ...value, [field]: mode as ReservationMode })
        }
      >
        <SelectTrigger
          id={id}
          className='w-full'
          aria-describedby={`${id}-hint`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Object.entries(MODE_LABELS).map(([mode, text]) => (
            <SelectItem key={mode} value={mode}>
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p id={`${id}-hint`} className='text-[12px] text-[var(--text-muted)]'>
        {hint}
      </p>
    </div>
  )
}

function MoneyField({
  id,
  label,
  hint,
  value,
  onChange,
}: {
  id: string
  label: string
  hint?: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <div className='grid gap-1.5'>
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        inputMode='decimal'
        value={value}
        aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={(event) => onChange(event.target.value)}
        className='font-mono-tabular font-semibold'
      />
      {hint && (
        <p id={`${id}-hint`} className='text-[12px] text-[var(--text-muted)]'>
          {hint}
        </p>
      )}
    </div>
  )
}

export function OverdraftPolicySection({
  overdraft,
  onOverdraftChange,
  ...policy
}: SectionProps & {
  overdraft: OverdraftForm
  onOverdraftChange: (value: OverdraftForm) => void
}) {
  const overview = useQuery({
    queryKey: ['admin-dashboard-overview', 'recent-markup'],
    queryFn: () => dashboardApi.getOverview(),
  })
  const markupBps = realizedMarkupBps(overview.data?.reporting_summary)
  const exceedsMarkup =
    markupBps !== null &&
    Number(policy.value.overdraft_topup_ratio_bps) > markupBps
  return (
    <SectionCard
      title='对话实测与透支'
      description='长对话可以按实测用量和缓存价少冻结余额。缓存没有命中时可能欠款，欠款不超过下面的透支上限。'
    >
      <div className='grid grid-cols-1 items-start gap-x-6 gap-y-5 md:grid-cols-2'>
        <ModeField
          {...policy}
          field='reservation_session_evidence_mode'
          label='按上一轮实测预扣'
          hint='仅观察时只记录指标，不改变冻结金额。'
        />
        <ModeField
          {...policy}
          field='reservation_cache_mode'
          label='按缓存命中价预扣'
          hint='启用后还需设置透支上限才会生效。'
        />
        {OVERDRAFT_CURRENCIES.map((currency) => (
          <MoneyField
            key={currency}
            id={`st-overdraft-${currency}`}
            label={`单个组织透支上限（${currency}）`}
            hint={
              currency === 'USD'
                ? '0 表示不允许透支，最高 $10。'
                : '0 表示不允许透支，超过等值 $10 的部分不生效。'
            }
            value={overdraft.limits[currency]}
            onChange={(limit) =>
              onOverdraftChange({
                ...overdraft,
                limits: { ...overdraft.limits, [currency]: limit },
              })
            }
          />
        ))}
        <MoneyField
          id='st-overdraft-daily'
          label='全平台每日新增欠款上限（USD）'
          hint='当天新增欠款达到后，所有组织停止透支，次日 UTC 零点恢复。0 表示停用透支。'
          value={overdraft.dailyNewDebt}
          onChange={(dailyNewDebt) =>
            onOverdraftChange({ ...overdraft, dailyNewDebt })
          }
        />
        <IntegerField
          {...policy}
          field='overdraft_topup_ratio_bps'
          hint='2,000 表示 20%。透支上限不超过组织净充值的这个比例，赠金不计入。'
        />
        <IntegerField
          {...policy}
          field='overdraft_topup_hold_days'
          hint='避免用刚付款、可能被拒付的充值换取透支额度。'
        />
        <IntegerField
          {...policy}
          field='reservation_cache_recover_hits'
          hint='缓存一次未命中后停用，连续命中这么多次才恢复。'
        />
      </div>
      {exceedsMarkup && (
        <Alert variant='destructive' className='mt-5'>
          <AlertDescription>
            透支比例高于近 30 天的实际加价率（
            {(markupBps / 100).toFixed(2)}%）。客户透支后弃用账号，平台会亏损。
          </AlertDescription>
        </Alert>
      )}
    </SectionCard>
  )
}
