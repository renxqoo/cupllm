import { CopyableText } from '@gateway/console-ui/display/copyable-text'
import { DetailList } from '@gateway/console-ui/display/detail-list'
import { DetailSheet } from '@gateway/console-ui/display/detail-sheet'
import { JsonView } from '@gateway/console-ui/display/json-view'
import { formatDateTime } from '@gateway/console-ui/lib/datetime'
import { Button } from '@gateway/console-ui/ui/button'
import { Gavel } from 'lucide-react'
import { type AdminAsyncTask } from '@/api/observability'
import { StatusBadge } from '@/components/display/status-badge'

export type AsyncTaskDetailSheetProps = {
  task: AdminAsyncTask | null
  onClose: () => void
  onResolve: (task: AdminAsyncTask) => void
}

export function AsyncTaskDetailSheet({
  task,
  onClose,
  onResolve,
}: AsyncTaskDetailSheetProps) {
  return (
    <DetailSheet
      open={Boolean(task)}
      onClose={onClose}
      size='md'
      title='异步任务详情'
      copyableId={task?.public_id}
      badge={
        task ? (
          <StatusBadge domain='asyncTaskStatus' value={task.status} dot />
        ) : undefined
      }
      description={task ? `${task.model_public_id} · ${task.operation}` : ''}
      footer={
        task?.refund_eligibility === 'MANUAL_REVIEW' ? (
          <Button
            type='button'
            onClick={() => {
              onClose()
              onResolve(task)
            }}
          >
            <Gavel className='size-3.5' /> 进入人工复核
          </Button>
        ) : undefined
      }
    >
      {task && (
        <div className='space-y-5'>
          <section className='token-well p-4'>
            <DetailList
              columns={2}
              items={[
                {
                  label: '任务 ID',
                  value: <CopyableText value={task.public_id} />,
                },
                {
                  label: 'Request ID',
                  value: <CopyableText value={task.request_id} />,
                },
                {
                  label: 'Charge ID',
                  value: <CopyableText value={task.charge_id} />,
                },
                {
                  label: '上游任务 ID',
                  value: <CopyableText value={task.upstream_task_id} />,
                },
                {
                  label: '任务状态',
                  value: (
                    <StatusBadge
                      domain='asyncTaskStatus'
                      value={task.status}
                      dot
                    />
                  ),
                },
                {
                  label: '退款资格',
                  value: (
                    <StatusBadge
                      domain='refundEligibility'
                      value={task.refund_eligibility}
                      dot
                    />
                  ),
                },
                {
                  label: '上游已计费 / 用户取消',
                  value: `${task.upstream_billed ? '是' : '否'} / ${task.user_cancelled ? '是' : '否'}`,
                },
                {
                  label: '失败分类',
                  value: (
                    <span className='font-mono-tabular text-[12px]'>
                      {task.failure_category ?? '—'}
                    </span>
                  ),
                },
                {
                  label: '创建时间',
                  value: (
                    <span className='font-mono-tabular text-[12px]'>
                      {formatDateTime(task.created_at, true)}
                    </span>
                  ),
                },
                {
                  label: '完成时间',
                  value: (
                    <span className='font-mono-tabular text-[12px]'>
                      {formatDateTime(task.completed_at, true)}
                    </span>
                  ),
                },
              ]}
            />
          </section>
          {task.result_json && (
            <section className='space-y-2'>
              <h3 className='text-[13px] font-semibold text-[var(--text-primary)]'>
                结果载荷{' '}
                <span className='font-mono-tabular text-[12px] font-normal text-[var(--text-muted)]'>
                  result_json
                </span>
              </h3>
              <JsonView title='result_json' value={task.result_json} />
            </section>
          )}
        </div>
      )}
    </DetailSheet>
  )
}
