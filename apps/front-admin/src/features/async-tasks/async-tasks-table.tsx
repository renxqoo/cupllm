import { Amount } from '@gateway/console-ui/display/amount'
import { CopyableText } from '@gateway/console-ui/display/copyable-text'
import { formatDateTime } from '@gateway/console-ui/lib/datetime'
import { type CurrencyRegistry } from '@gateway/console-ui/lib/money'
import { cn } from '@gateway/console-ui/lib/utils'
import { DataTableCard } from '@gateway/console-ui/page/data-table-card'
import { Button } from '@gateway/console-ui/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@gateway/console-ui/ui/table'
import { Eye, Gavel } from 'lucide-react'
import { type AdminAsyncTask } from '@/api/observability'
import { ProviderBadge } from '@/components/display/provider-badge'
import { StatusBadge } from '@/components/display/status-badge'

export type AsyncTasksTableProps = {
  items: readonly AdminAsyncTask[]
  registry: CurrencyRegistry
  selectedTaskId?: string | null
  hasPrev: boolean
  hasNext: boolean
  onPrev: () => void
  onNext: () => void
  onInspect: (task: AdminAsyncTask) => void
  onResolve: (task: AdminAsyncTask) => void
}

export function AsyncTasksTable({
  items,
  registry,
  selectedTaskId,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  onInspect,
  onResolve,
}: AsyncTasksTableProps) {
  return (
    <DataTableCard
      isEmpty={items.length === 0}
      emptyTitle='暂无匹配的异步任务记录。'
      emptyDescription='可切换为「全部任务」或放宽状态筛选查看历史队列。'
      countLabel={`本页 ${items.length} 条 · Keyset 游标分页`}
      hasPrev={hasPrev}
      hasNext={hasNext}
      onPrev={onPrev}
      onNext={onNext}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>创建时间 / 任务 ID</TableHead>
            <TableHead>组织 / 模型</TableHead>
            <TableHead>任务状态</TableHead>
            <TableHead>失败分类 / 退款资格</TableHead>
            <TableHead className='text-right'>关联费用</TableHead>
            <TableHead className='text-right'>操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((task) => {
            const needsReview = task.refund_eligibility === 'MANUAL_REVIEW'
            const isSelected = selectedTaskId === task.id
            return (
              <TableRow
                key={task.id}
                data-state={isSelected ? 'selected' : undefined}
                className={cn(
                  needsReview &&
                    !isSelected &&
                    'bg-[var(--status-warning-bg)]/45 shadow-[inset_3px_0_0_var(--chart-series-4)]',
                  needsReview &&
                    isSelected &&
                    'shadow-[inset_3px_0_0_var(--chart-series-4)]'
                )}
              >
                <TableCell>
                  <div className='space-y-0.5'>
                    <CopyableText
                      value={task.public_id}
                      className='font-semibold text-[var(--text-primary)]'
                    />
                    <div className='font-mono-tabular text-[11.5px] whitespace-nowrap text-[var(--text-muted)]'>
                      {formatDateTime(task.created_at)}
                    </div>
                  </div>
                </TableCell>
                <TableCell>
                  <div className='space-y-0.5'>
                    <div className='text-[13px] font-medium text-[var(--text-primary)]'>
                      {task.organization_name ?? task.organization_id}
                    </div>
                    <div className='font-mono-tabular flex items-center gap-1.5 text-[12px] text-[var(--text-muted)]'>
                      <ProviderBadge provider={task.model_public_id} />
                      <span>
                        {task.model_public_id} · {task.operation}
                      </span>
                    </div>
                  </div>
                </TableCell>
                <TableCell>
                  <StatusBadge
                    domain='asyncTaskStatus'
                    value={task.status}
                    dot
                  />
                </TableCell>
                <TableCell>
                  <div className='space-y-1'>
                    <div>
                      <StatusBadge
                        domain='refundEligibility'
                        value={task.refund_eligibility}
                        dot
                      />
                    </div>
                    {task.failure_category && (
                      <div className='font-mono-tabular text-[11.5px] text-[var(--text-secondary)]'>
                        {task.failure_category}
                      </div>
                    )}
                  </div>
                </TableCell>
                <TableCell className='text-right'>
                  {task.charge_cost_atoms && task.charge_currency ? (
                    <div className='space-y-0.5'>
                      <div className='text-[13px] font-semibold text-[var(--text-primary)]'>
                        <Amount
                          atoms={task.charge_cost_atoms}
                          currency={task.charge_currency}
                          registry={registry}
                        />
                      </div>
                      {task.charge_refunded_atoms &&
                      BigInt(task.charge_refunded_atoms) > 0n ? (
                        <div className='font-mono-tabular text-[11.5px] text-[var(--status-success)]'>
                          已退{' '}
                          <Amount
                            atoms={task.charge_refunded_atoms}
                            currency={task.charge_currency}
                            registry={registry}
                          />
                        </div>
                      ) : task.charge_id ? (
                        <div className='font-mono-tabular text-[11px] text-[var(--text-muted)]'>
                          {task.charge_id.slice(0, 12)}…
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <span className='text-[12px] text-[var(--text-muted)]'>
                      —
                    </span>
                  )}
                </TableCell>
                <TableCell className='w-px text-right whitespace-nowrap'>
                  <div className='inline-flex items-center justify-end gap-1.5'>
                    {needsReview && (
                      <Button
                        type='button'
                        size='sm'
                        onClick={() => onResolve(task)}
                      >
                        <Gavel className='size-3.5' /> 复核处理
                      </Button>
                    )}
                    <Button
                      type='button'
                      size='sm'
                      variant='outline'
                      onClick={() => onInspect(task)}
                    >
                      <Eye className='size-3.5' /> 详情
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </DataTableCard>
  )
}
