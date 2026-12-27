import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { systemEventsApi } from '@/api'
import { formatDateTime } from '@gateway/console-ui/lib/datetime'
import { DataTableCard } from '@gateway/console-ui/page/data-table-card'
import { QueryContent } from '@gateway/console-ui/page/query-content'
import { Button } from '@gateway/console-ui/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@gateway/console-ui/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@gateway/console-ui/ui/table'
import {
  type SystemEventService,
  type SystemEventView,
} from '@gateway/contracts/console-types'
import { Check, Eye } from 'lucide-react'
import { toast } from 'sonner'
import { type SystemEventsCursor } from '@/api/system-events'
import { describeError } from '@/lib/api-error'
import {
  SYSTEM_EVENT_DESCRIPTIONS,
  SYSTEM_EVENT_SERVICE_LABELS,
  systemEventSubject,
} from '@/lib/system-events'
import { StatusBadge } from '@/components/display/status-badge'
import { PageLayout } from '@/components/page/page-layout'
import { SystemEventDetailSheet } from './system-event-detail-sheet'

type StatusFilter = 'OPEN' | 'RESOLVED' | 'all'
type ServiceFilter = SystemEventService | 'all'

export function SystemEventsPage() {
  const queryClient = useQueryClient()
  const [status, setStatus] = useState<StatusFilter>('OPEN')
  const [service, setService] = useState<ServiceFilter>('all')
  const [cursors, setCursors] = useState<SystemEventsCursor[]>([])
  const [inspecting, setInspecting] = useState<SystemEventView | null>(null)
  const cursor = cursors.at(-1)

  const eventsQuery = useQuery({
    queryKey: ['admin-system-events', status, service, cursor],
    queryFn: () =>
      systemEventsApi.list({
        limit: 50,
        ...(status !== 'all' ? { status } : {}),
        ...(service !== 'all' ? { service } : {}),
        ...cursor,
      }),
  })

  const resolveMutation = useMutation({
    mutationFn: (event: SystemEventView) => systemEventsApi.resolve(event.id),
    onSuccess: () => {
      toast.success('已标记为已处理，再次发生时会重新出现')
      setInspecting(null)
      void queryClient.invalidateQueries({ queryKey: ['admin-system-events'] })
      void queryClient.invalidateQueries({ queryKey: ['admin-action-items'] })
    },
    onError: (error) => toast.error(describeError(error).message),
  })

  return (
    <PageLayout
      title='系统事件'
      description='网关、后台任务、计费与控制台自身发生的异常。相同问题合并为一条并累计次数，每条都说明影响与处理办法。'
      actions={
        <div className='flex flex-wrap items-center gap-2'>
          <Select
            value={status}
            onValueChange={(next) => {
              setStatus(next as StatusFilter)
              setCursors([])
            }}
          >
            <SelectTrigger aria-label='处理状态' className='h-9 w-32'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='OPEN'>未处理</SelectItem>
              <SelectItem value='RESOLVED'>已处理</SelectItem>
              <SelectItem value='all'>全部状态</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={service}
            onValueChange={(next) => {
              setService(next as ServiceFilter)
              setCursors([])
            }}
          >
            <SelectTrigger aria-label='来源服务' className='h-9 w-36'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='all'>全部服务</SelectItem>
              {Object.entries(SYSTEM_EVENT_SERVICE_LABELS).map(
                ([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                )
              )}
            </SelectContent>
          </Select>
        </div>
      }
    >
      <QueryContent query={eventsQuery}>
        {({ items, next_cursor, total }) => (
          <DataTableCard
            isEmpty={items.length === 0}
            emptyTitle='没有符合条件的系统事件。'
            emptyDescription='系统自身出现异常时会自动记录在这里。'
            total={total}
            countLabel={`共 ${total} 条`}
            hasPrev={cursors.length > 0}
            hasNext={next_cursor !== null}
            onPrev={() => setCursors((prev) => prev.slice(0, -1))}
            onNext={() => {
              if (next_cursor) setCursors((prev) => [...prev, next_cursor])
            }}
          >
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>事件 / 影响</TableHead>
                  <TableHead>来源 / 对象</TableHead>
                  <TableHead>次数</TableHead>
                  <TableHead>最近发生</TableHead>
                  <TableHead className='text-right'>处置</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((event) => {
                  const { title, impact } =
                    SYSTEM_EVENT_DESCRIPTIONS[event.code]
                  return (
                    <TableRow key={event.id}>
                      <TableCell className='max-w-md whitespace-normal'>
                        <div className='flex flex-wrap items-center gap-2'>
                          <StatusBadge
                            domain='systemEventSeverity'
                            value={event.severity}
                            dot
                          />
                          <span className='text-[13px] font-semibold text-[var(--text-primary)]'>
                            {title}
                          </span>
                        </div>
                        <p className='mt-1 text-[12px] text-[var(--text-secondary)]'>
                          {impact}
                        </p>
                      </TableCell>
                      <TableCell>
                        <div className='text-[13px]'>
                          {SYSTEM_EVENT_SERVICE_LABELS[event.service]}
                        </div>
                        <div className='font-mono-tabular max-w-56 truncate text-[11.5px] text-[var(--text-muted)]'>
                          {systemEventSubject(event)}
                        </div>
                      </TableCell>
                      <TableCell className='font-mono-tabular'>
                        {event.occurrences.toLocaleString()}
                      </TableCell>
                      <TableCell className='font-mono-tabular text-[12.5px] whitespace-nowrap'>
                        {formatDateTime(event.last_seen_at)}
                      </TableCell>
                      <TableCell className='w-px text-right whitespace-nowrap'>
                        <div className='inline-flex gap-2'>
                          <Button
                            type='button'
                            size='sm'
                            variant='outline'
                            onClick={() => setInspecting(event)}
                          >
                            <Eye className='size-3.5' /> 详情
                          </Button>
                          {!event.resolved_at && (
                            <Button
                              type='button'
                              size='sm'
                              variant='soft'
                              disabled={resolveMutation.isPending}
                              onClick={() => resolveMutation.mutate(event)}
                            >
                              <Check className='size-3.5' /> 已处理
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </DataTableCard>
        )}
      </QueryContent>
      <SystemEventDetailSheet
        event={inspecting}
        resolving={resolveMutation.isPending}
        onClose={() => setInspecting(null)}
        onResolve={(event) => resolveMutation.mutate(event)}
      />
    </PageLayout>
  )
}
