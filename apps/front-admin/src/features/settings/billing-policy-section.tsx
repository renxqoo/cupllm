import { SectionCard } from '@gateway/console-ui/page/section-card'
import { Input } from '@gateway/console-ui/ui/input'
import { Label } from '@gateway/console-ui/ui/label'
import { Switch } from '@gateway/console-ui/ui/switch'
import {
  billingPolicyLabel,
  type BillingPolicyForm,
  type BillingPolicyIntegerField,
  type BillingPolicySwitchField,
} from './billing-policy-helpers'

export type SectionProps = {
  value: BillingPolicyForm
  onChange: (value: BillingPolicyForm) => void
}

export function IntegerField({
  field,
  hint,
  value,
  onChange,
}: SectionProps & { field: BillingPolicyIntegerField; hint: string }) {
  const id = `st-${field}`
  return (
    <div className='grid gap-1.5'>
      <Label htmlFor={id}>{billingPolicyLabel(field)}</Label>
      <Input
        id={id}
        inputMode='numeric'
        value={value[field]}
        aria-describedby={`${id}-hint`}
        onChange={(event) =>
          onChange({ ...value, [field]: event.target.value })
        }
        className='font-mono-tabular font-semibold'
      />
      <p id={`${id}-hint`} className='text-[12px] text-[var(--text-muted)]'>
        {hint}
      </p>
    </div>
  )
}

function SwitchField({
  field,
  label,
  hint,
  value,
  onChange,
}: SectionProps & {
  field: BillingPolicySwitchField
  label: string
  hint: string
}) {
  const id = `st-${field}`
  return (
    <div className='flex items-start justify-between gap-4'>
      <div className='grid gap-1'>
        <Label htmlFor={id}>{label}</Label>
        <p id={`${id}-hint`} className='text-[12px] text-[var(--text-muted)]'>
          {hint}
        </p>
      </div>
      <Switch
        id={id}
        checked={value[field]}
        aria-describedby={`${id}-hint`}
        onCheckedChange={(checked) => onChange({ ...value, [field]: checked })}
      />
    </div>
  )
}

export function BillingPolicySection(props: SectionProps) {
  return (
    <SectionCard
      title='预扣与防薅'
      description='控制请求开始前冻结多少余额，以及从未付费的组织和注册赠金的限制。'
    >
      <div className='grid grid-cols-1 items-start gap-x-6 gap-y-5 md:grid-cols-2'>
        <IntegerField
          {...props}
          field='reservation_input_safety_bps'
          hint='10,000 表示 1 倍。调高会多冻结余额，减少意外欠款，但不改变实际扣费。'
        />
        <IntegerField
          {...props}
          field='reservation_output_segment_tokens'
          hint='流式回答先冻结这么多输出，不够时再补。0 表示一次冻满最大输出。余额用完时回答会中途停止。'
        />
        <IntegerField
          {...props}
          field='reservation_min_output_tokens'
          hint='余额不足以支付这么多输出时直接拒绝，避免返回被截断的无用回答。'
        />
        <IntegerField
          {...props}
          field='unpaid_org_max_concurrency'
          hint='从未付费的组织同时进行的请求数上限，0 表示不额外限制。'
        />
        <IntegerField
          {...props}
          field='signup_bonus_ip_daily_limit'
          hint='超过次数仍可注册，只是没有赠金。'
        />
        <SwitchField
          {...props}
          field='unpaid_org_strict_input'
          label='未付费组织严格预扣'
          hint='请求带有大小未知的附件或托管工具时，按模型输入上限冻结。'
        />
        <SwitchField
          {...props}
          field='session_key_affinity_enabled'
          label='同一对话固定使用同一个 Key'
          hint='多数供应商按账号隔离缓存，固定后更容易命中缓存价。'
        />
        <SwitchField
          {...props}
          field='signup_bonus_requires_verified_email'
          label='验证邮箱后才发注册赠金'
          hint='关闭后注册即发放，批量注册的成本会明显降低。'
        />
      </div>
    </SectionCard>
  )
}
