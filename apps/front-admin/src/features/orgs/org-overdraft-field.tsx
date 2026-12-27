import { Input } from '@gateway/console-ui/ui/input'
import { Label } from '@gateway/console-ui/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@gateway/console-ui/ui/select'
import {
  type OrgOverdraftForm,
  type OverdraftMode,
} from './org-overdraft-helpers'

export function OrgOverdraftField({
  currency,
  value,
  onChange,
}: {
  currency: string
  value: OrgOverdraftForm
  onChange: (value: OrgOverdraftForm) => void
}) {
  return (
    <div className='space-y-2'>
      <Label htmlFor='org-overdraft-mode'>透支上限（{currency}）</Label>
      <Select
        value={value.mode}
        onValueChange={(mode) =>
          onChange({ ...value, mode: mode as OverdraftMode })
        }
      >
        <SelectTrigger id='org-overdraft-mode' className='w-full'>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value='inherit'>跟随全局规则</SelectItem>
          <SelectItem value='forbidden'>禁止透支</SelectItem>
          <SelectItem value='custom'>自定义上限</SelectItem>
        </SelectContent>
      </Select>
      {value.mode === 'custom' && (
        <Input
          inputMode='decimal'
          aria-label='自定义透支上限'
          value={value.amount}
          onChange={(event) =>
            onChange({ ...value, amount: event.target.value })
          }
          placeholder='金额'
          className='font-mono-tabular'
        />
      )}
      <p className='text-[12px] text-[var(--text-muted)]'>
        自定义上限不受充值比例限制，最高等值 $10。发生过拒付的组织始终不能透支。
      </p>
    </div>
  )
}
