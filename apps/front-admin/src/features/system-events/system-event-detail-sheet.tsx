import { CopyableText } from '@gateway/console-ui/display/copyable-text'
import { DetailList } from '@gateway/console-ui/display/detail-list'
import { DetailSheet } from '@gateway/console-ui/display/detail-sheet'
import { JsonView } from '@gateway/console-ui/display/json-view'
import { formatDateTime } from '@gateway/console-ui/lib/datetime'
import { Button } from '@gateway/console-ui/ui/button'
import { type SystemEventView } from '@gateway/contracts/console-types'
import {
  SYSTEM_EVENT_DESCRIPTIONS,
  SYSTEM_EVENT_SERVICE_LABELS,
  systemEventSubject,
} from '@/lib/system-events'
import { StatusBadge } from '@/components/display/status-badge'

export function SystemEventDetailSheet({
  event,
  resolving,
  onClose,
  onResolve,
}: {
  event: SystemEventView | null
  resolving: boolean
  onClose: () => void
  onResolve: (event: SystemEventView) => void
}) {
  const description = event && SYSTEM_EVENT_DESCRIPTIONS[event.code]
  return (
    <DetailSheet
      open={event !== null}
      onClose={onClose}
      size='md'
      title={description?.title ?? '系统事件'}
      copyableId={event?.id}
      badge={
        event ? (
          <StatusBadge
            domain='systemEventSeverity'
            value={event.severity}
            dot
          />
        ) : undefined
      }
      description={event ? SYSTEM_EVENT_SERVICE_LABELS[event.service] : ''}
      footer={
        event && !event.resolved_at ? (
          <Button
            type='button'
            disabled={resolving}
            onClick={() => onResolve(event)}
          >
            标记为已处理
          </Button>
        ) : undefined
      }
    >
      {event && description && (
        <div className='space-y-5'>
          <section className='token-well space-y-3 p-4 text-[13px] text-[var(--text-primary)]'>
            <div>
              <h3 className='text-[12px] font-semibold text-[var(--text-muted)]'>
                影响
              </h3>
              <p>{description.impact}</p>
            </div>
            <div>
              <h3 className='text-[12px] font-semibold text-[var(--text-muted)]'>
                处理建议
              </h3>
              <p>{description.action}</p>
            </div>
          </section>
          <section className='token-well p-4'>
            <DetailList
              columns={2}
              items={[
                {
                  label: '影响对象',
                  value: <CopyableText value={systemEventSubject(event)} />,
                },
                {
                  label: '发生次数',
                  value: event.occurrences.toLocaleString(),
                },
                {
                  label: '首次发生',
                  value: formatDateTime(event.first_seen_at, true),
                },
                {
                  label: '最近发生',
                  value: formatDateTime(event.last_seen_at, true),
                },
                {
                  label: '处理时间',
                  value: event.resolved_at
                    ? formatDateTime(event.resolved_at, true)
                    : '未处理',
                },
                { label: '事件代码', value: event.code },
              ]}
            />
          </section>
          {event.message && (
            <section className='space-y-1.5'>
              <h3 className='text-[12px] font-semibold text-[var(--text-muted)]'>
                原始错误信息
              </h3>
              <p className='font-mono-tabular text-[12px] break-words text-[var(--status-danger)]'>
                {event.message}
              </p>
            </section>
          )}
          {Object.keys(event.detail).length > 0 && (
            <JsonView value={event.detail} />
          )}
        </div>
      )}
    </DetailSheet>
  )
}
