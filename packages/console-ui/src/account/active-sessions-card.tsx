import { useMemo, useState } from 'react'
import {
  useMutation,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query'
import { type ColumnDef } from '@tanstack/react-table'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { ConfirmDialog } from '../chrome/confirm-dialog'
import { CopyableText } from '../display/copyable-text'
import { ConfirmAction } from '../form'
import { describeError, type ApiErrorInfo } from '../lib/api-error'
import { formatDateTime } from '../lib/datetime'
import { type WriteResult } from '../lib/http'
import { QueryContent } from '../page/query-content'
import { SectionCard } from '../page/section-card'
import { DataGrid } from '../table'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'

export type AccountSessionItem = {
  id: string
  audience: 'client' | 'admin'
  ip: string | null
  user_agent: string | null
  current: boolean
  expires_at: string
  created_at: string
}

export type ActiveSessionsCardProps = {
  query: UseQueryResult<{ items: AccountSessionItem[] }>
  title?: string
  description?: string
  headerHint?: string
  showAudience?: boolean
  showCountBadge?: boolean
  allowRevokeCurrent?: boolean
  confirmRevoke?: boolean
  allowRevokeAllOthers?: boolean
  revokeLabel?: string
  revokingLabel?: string
  currentActionLabel?: string
  currentStaticLabel?: string
  emptyText?: string
  refreshKeys?: readonly string[]
  parseError?: (error: unknown) => ApiErrorInfo
  onRevokeSession: (
    session: AccountSessionItem
  ) => Promise<WriteResult<unknown>>
  onRevokeAllOthers?: (sessions: AccountSessionItem[]) => Promise<void>
  onSessionRevoked?: (session: AccountSessionItem) => void
}

export function ActiveSessionsCard({
  query,
  title = '活跃登录会话',
  description,
  headerHint,
  showAudience = false,
  showCountBadge = false,
  allowRevokeCurrent = true,
  confirmRevoke = true,
  allowRevokeAllOthers = false,
  revokeLabel = '踢出',
  revokingLabel = '踢出中…',
  currentActionLabel = '退出当前会话',
  currentStaticLabel = '当前设备',
  emptyText = '暂无活跃会话记录。',
  refreshKeys = [],
  parseError = describeError,
  onRevokeSession,
  onRevokeAllOthers,
  onSessionRevoked,
}: ActiveSessionsCardProps) {
  const queryClient = useQueryClient()
  const [confirmingSession, setConfirmingSession] =
    useState<AccountSessionItem | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [revokeAllOpen, setRevokeAllOpen] = useState(false)

  const { mutate: revokeSessionDirect } = useMutation({
    mutationFn: (session: AccountSessionItem) => onRevokeSession(session),
    onMutate: (session) => setRevokingId(session.id),
    onSuccess: (_result, session) => {
      onSessionRevoked?.(session)
      if (!session.current) {
        for (const key of refreshKeys) {
          void queryClient.invalidateQueries({ queryKey: [key] })
        }
      }
    },
    onError: (err) => toast.error(parseError(err).message),
    onSettled: () => setRevokingId(null),
  })

  const revokeAllMutation = useMutation({
    mutationFn: async (sessions: AccountSessionItem[]) => {
      if (onRevokeAllOthers) {
        await onRevokeAllOthers(sessions)
      } else {
        await Promise.all(sessions.map((item) => onRevokeSession(item)))
      }
      return sessions.length
    },
    onSuccess: (count) => {
      toast.success(`已吊销其他 ${count} 个活跃会话`)
      setRevokeAllOpen(false)
    },
    onError: (err) => toast.error(parseError(err).message),
    onSettled: () => {
      for (const key of refreshKeys) {
        void queryClient.invalidateQueries({ queryKey: [key] })
      }
    },
  })

  const items = query.data?.items
  const otherSessions = useMemo(
    () => (items ?? []).filter((item) => !item.current),
    [items]
  )

  const columns = useMemo<ColumnDef<AccountSessionItem>[]>(
    () => [
      {
        accessorKey: 'id',
        header: showAudience ? '会话 / 端' : '会话标识',
        cell: ({ row }) => (
          <div>
            <div className='flex flex-wrap items-center gap-2'>
              <CopyableText
                value={row.original.id}
                className='font-mono text-xs font-semibold text-[var(--text-primary)]'
              />
              {row.original.current && (
                <Badge variant='success'>当前会话</Badge>
              )}
            </div>
            {showAudience && (
              <div className='mt-0.5 flex items-center gap-1.5 text-[12px] text-[var(--text-muted)]'>
                <Badge
                  variant='outline'
                  className='font-mono-tabular px-1.5 py-0 text-[11px]'
                >
                  {row.original.audience}
                </Badge>
                <span>
                  {row.original.audience === 'admin'
                    ? '管理控制面'
                    : '开发者门户'}
                </span>
              </div>
            )}
          </div>
        ),
      },
      {
        accessorKey: 'ip',
        header: showAudience ? '来源 IP' : '登录 IP',
        cell: ({ row }) => (
          <span className='font-mono-tabular text-xs whitespace-nowrap'>
            {row.original.ip ?? '—'}
          </span>
        ),
      },
      {
        accessorKey: 'user_agent',
        header: '设备 / User-Agent',
        cell: ({ row }) =>
          row.original.user_agent ? (
            <span
              className='block max-w-xs truncate text-xs text-muted-foreground'
              title={row.original.user_agent}
            >
              {row.original.user_agent}
            </span>
          ) : (
            <span className='text-xs text-muted-foreground'>—</span>
          ),
      },
      {
        accessorKey: 'created_at',
        header: '登录时间',
        cell: ({ row }) => (
          <span className='font-mono-tabular text-xs whitespace-nowrap'>
            {formatDateTime(row.original.created_at)}
          </span>
        ),
      },
      {
        accessorKey: 'expires_at',
        header: '过期时间',
        cell: ({ row }) => (
          <span className='font-mono-tabular text-xs whitespace-nowrap'>
            {formatDateTime(row.original.expires_at)}
          </span>
        ),
      },
      {
        id: 'actions',
        header: '操作',
        meta: { className: 'w-px text-right whitespace-nowrap' },
        cell: ({ row: { original } }) => {
          if (original.current && !allowRevokeCurrent) {
            return (
              <span className='text-[12px] font-medium text-[var(--text-muted)]'>
                {currentStaticLabel}
              </span>
            )
          }
          if (confirmRevoke) {
            return (
              <Button
                type='button'
                size='sm'
                variant='outline'
                onClick={() => setConfirmingSession(original)}
              >
                {original.current ? currentActionLabel : revokeLabel}
              </Button>
            )
          }
          return (
            <Button
              type='button'
              size='sm'
              variant='ghost'
              disabled={revokingId === original.id}
              onClick={() => revokeSessionDirect(original)}
              className='hover-danger-bg text-[var(--status-danger)] hover:text-[var(--status-danger)]'
            >
              <Trash2 className='size-3.5' aria-hidden='true' />
              <span>
                {revokingId === original.id ? revokingLabel : revokeLabel}
              </span>
            </Button>
          )
        },
      },
    ],
    [
      allowRevokeCurrent,
      confirmRevoke,
      currentActionLabel,
      currentStaticLabel,
      revokeLabel,
      revokeSessionDirect,
      revokingId,
      revokingLabel,
      showAudience,
    ]
  )

  const hasActions =
    (showCountBadge && items !== undefined) ||
    Boolean(headerHint) ||
    (allowRevokeAllOthers && otherSessions.length > 0)

  return (
    <>
      <SectionCard
        title={title}
        description={description}
        actions={
          hasActions ? (
            <div className='flex flex-wrap items-center gap-2.5'>
              {showCountBadge && items !== undefined && (
                <Badge variant='secondary' className='font-mono-tabular'>
                  {items.length} 个设备
                </Badge>
              )}
              {headerHint && (
                <span className='hidden text-[12px] text-[var(--text-muted)] sm:inline'>
                  {headerHint}
                </span>
              )}
              {allowRevokeAllOthers && otherSessions.length > 0 && (
                <Button
                  type='button'
                  size='sm'
                  variant='outline'
                  onClick={() => setRevokeAllOpen(true)}
                  className='hover-danger-bg border-[var(--status-danger-border)] text-[var(--status-danger)] hover:text-[var(--status-danger)]'
                >
                  吊销其他全部会话
                </Button>
              )}
            </div>
          ) : undefined
        }
      >
        <QueryContent query={query}>
          {({ items: sessionRows }) => (
            <DataGrid
              rows={sessionRows}
              columns={columns}
              getRowId={(row) => row.id}
              emptyText={emptyText}
            />
          )}
        </QueryContent>
      </SectionCard>

      {confirmingSession && (
        <ConfirmAction
          title={
            confirmingSession.current ? '退出当前登录会话' : '踢出活跃会话'
          }
          description={
            confirmingSession.current
              ? '确认撤销当前会话并退出登录吗？你需要重新登录才能继续访问控制台。'
              : `确认立即踢出会话 ${confirmingSession.id.slice(0, 8)}…（IP: ${confirmingSession.ip ?? '未知'}）吗？`
          }
          confirmText={confirmingSession.current ? '确认退出' : '确认踢出'}
          destructive
          successText={confirmingSession.current ? '已退出登录' : '会话已踢出'}
          refresh={confirmingSession.current ? undefined : [...refreshKeys]}
          parseError={parseError}
          onConfirm={async () => {
            const target = confirmingSession
            const result = await onRevokeSession(target)
            onSessionRevoked?.(target)
            return result
          }}
          onClose={() => setConfirmingSession(null)}
        />
      )}

      {allowRevokeAllOthers && (
        <ConfirmDialog
          open={revokeAllOpen}
          onOpenChange={setRevokeAllOpen}
          title='吊销其他全部活跃会话'
          desc={`确认踢出除当前设备外的全部 ${otherSessions.length} 个活跃会话？被踢出设备需重新登录。`}
          cancelBtnText='取消'
          confirmText='确认全部吊销'
          destructive
          isLoading={revokeAllMutation.isPending}
          handleConfirm={() => revokeAllMutation.mutate(otherSessions)}
        />
      )}
    </>
  )
}
