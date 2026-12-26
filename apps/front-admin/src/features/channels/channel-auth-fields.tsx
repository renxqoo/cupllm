import { Input } from '@gateway/console-ui/ui/input'
import { Label } from '@gateway/console-ui/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@gateway/console-ui/ui/select'
import { type ChannelAuthForm } from './channel-auth'

const SCHEMES = [
  { value: 'bearer', label: 'Authorization: Bearer 密钥' },
  { value: 'header', label: '自定义请求头' },
  { value: 'query', label: '查询参数' },
  { value: 'none', label: '无需鉴权' },
] as const

export function ChannelAuthFields({
  value,
  onChange,
}: {
  value: ChannelAuthForm
  onChange: (value: ChannelAuthForm) => void
}) {
  const named = value.scheme === 'header' || value.scheme === 'query'
  return (
    <div className='grid gap-4 sm:grid-cols-2'>
      <div className='grid gap-1.5'>
        <Label htmlFor='ch-auth-scheme'>上游鉴权方式</Label>
        <Select
          value={value.scheme}
          onValueChange={(scheme) =>
            onChange({ ...value, scheme: scheme as ChannelAuthForm['scheme'] })
          }
        >
          <SelectTrigger id='ch-auth-scheme' className='w-full'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SCHEMES.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {value.scheme === 'none' && (
          <p className='text-[12px] text-[var(--text-muted)]'>
            仍需添加一条密钥供调度使用，内容可填任意占位文字，不会发往上游。
          </p>
        )}
      </div>
      {named && (
        <div className='grid gap-1.5'>
          <Label htmlFor='ch-auth-name'>
            {value.scheme === 'header' ? '请求头名称' : '参数名称'}
          </Label>
          <Input
            id='ch-auth-name'
            className='font-mono-tabular'
            placeholder={value.scheme === 'header' ? 'X-API-Key' : 'api_key'}
            value={value.name}
            onChange={(event) =>
              onChange({ ...value, name: event.target.value })
            }
          />
        </div>
      )}
      {value.scheme === 'header' && (
        <div className='grid gap-1.5'>
          <Label htmlFor='ch-auth-prefix'>密钥前缀</Label>
          <Input
            id='ch-auth-prefix'
            className='font-mono-tabular'
            placeholder='可选，如 Token 加一个空格'
            value={value.prefix}
            onChange={(event) =>
              onChange({ ...value, prefix: event.target.value })
            }
          />
        </div>
      )}
    </div>
  )
}
