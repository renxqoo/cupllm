import { Checkbox } from '@gateway/console-ui/ui/checkbox'
import { Input } from '@gateway/console-ui/ui/input'
import { Label } from '@gateway/console-ui/ui/label'
import { type ServiceChannelInput } from '@/api/services'

export function ServiceChannelsField({
  channels,
  value,
  onChange,
}: {
  channels: readonly { id: string; name: string; base_url: string }[]
  value: readonly ServiceChannelInput[]
  onChange: (value: ServiceChannelInput[]) => void
}) {
  if (channels.length === 0)
    return (
      <p className='text-[12.5px] text-[var(--text-muted)]'>
        还没有可用渠道。请先在「渠道与密钥池」新建预设为 HTTP API
        的渠道并添加密钥。
      </p>
    )
  const update = (id: string, change: Partial<ServiceChannelInput>) =>
    onChange(
      value.map((item) =>
        item.channel_id === id ? { ...item, ...change } : item
      )
    )
  return (
    <div className='space-y-2'>
      {channels.map((channel) => {
        const bound = value.find((item) => item.channel_id === channel.id)
        return (
          <div
            key={channel.id}
            className='flex flex-wrap items-center gap-3 rounded-lg border border-[var(--border-subtle)] px-3 py-2'
          >
            <Checkbox
              id={`svc-ch-${channel.id}`}
              checked={Boolean(bound)}
              onCheckedChange={(checked) =>
                onChange(
                  checked
                    ? [
                        ...value,
                        { channel_id: channel.id, priority: 100, weight: 100 },
                      ]
                    : value.filter((item) => item.channel_id !== channel.id)
                )
              }
            />
            <Label
              htmlFor={`svc-ch-${channel.id}`}
              className='min-w-0 flex-1 flex-col items-start gap-0.5'
            >
              <span>{channel.name}</span>
              <span className='font-mono-tabular text-[11.5px] font-normal break-all text-[var(--text-muted)]'>
                {channel.base_url}
              </span>
            </Label>
            {bound &&
              (
                [
                  ['priority', '优先级'],
                  ['weight', '权重'],
                ] as const
              ).map(([field, label]) => (
                <Input
                  key={field}
                  type='number'
                  min={0}
                  max={100_000}
                  aria-label={`${channel.name} ${label}`}
                  title={label}
                  className='font-mono-tabular w-24'
                  value={bound[field]}
                  onChange={(event) =>
                    update(channel.id, { [field]: Number(event.target.value) })
                  }
                />
              ))}
          </div>
        )
      })}
    </div>
  )
}
