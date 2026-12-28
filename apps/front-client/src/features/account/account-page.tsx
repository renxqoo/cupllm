import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { type ColumnDef } from '@tanstack/react-table'
import { authApi } from '@/api'
import { AccountProfileSecurityCard } from '@gateway/console-ui/account/account-profile-security-card'
import { ActiveSessionsCard } from '@gateway/console-ui/account/active-sessions-card'
import { CopyableText } from '@gateway/console-ui/display/copyable-text'
import { DetailList } from '@gateway/console-ui/display/detail-list'
import { ConfirmAction } from '@gateway/console-ui/form'
import { formatDateTime } from '@gateway/console-ui/lib/datetime'
import { QueryContent } from '@gateway/console-ui/page/query-content'
import { SectionCard } from '@gateway/console-ui/page/section-card'
import { DataGrid } from '@gateway/console-ui/table'
import { Badge } from '@gateway/console-ui/ui/badge'
import { Button } from '@gateway/console-ui/ui/button'
import { LogOut } from 'lucide-react'
import { toast } from 'sonner'
import { toClientSession } from '@/api/auth'
import { useAuthStore, type OAuthAccountSummary } from '@/stores/auth-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { describeError } from '@/lib/api-error'
import { StatusBadge } from '@/components/display/status-badge'
import { PageLayout } from '@/components/page/page-layout'
import { EmailVerificationCard } from './email-verification-card'

export function AccountPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const setSession = useAuthStore((state) => state.setSession)
  const clearSession = useAuthStore((state) => state.clear)
  const resetWorkspace = useWorkspaceStore((state) => state.reset)
  const [unlinkingOAuth, setUnlinkingOAuth] =
    useState<OAuthAccountSummary | null>(null)

  const meQuery = useQuery({
    queryKey: ['client-me'],
    queryFn: () => authApi.me(),
  })

  const sessionsQuery = useQuery({
    queryKey: ['client-sessions'],
    queryFn: () => authApi.listSessions(),
  })

  const oauthProvidersQuery = useQuery({
    queryKey: ['oauth-providers'],
    queryFn: () => authApi.getOAuthProviders(),
    staleTime: 60_000,
    retry: false,
  })

  useEffect(() => {
    if (meQuery.data) {
      setSession(toClientSession(meQuery.data))
    }
  }, [meQuery.data, setSession])

  async function handleSignOut() {
    await authApi.logout().catch(() => undefined)
    queryClient.clear()
    clearSession()
    resetWorkspace()
    void navigate({ to: '/sign-in' })
  }

  const hasPassword = meQuery.data?.has_password ?? true
  const oauthCount = meQuery.data?.oauth_accounts.length ?? 0
  const canUnlinkOAuth = hasPassword || oauthCount > 1
  const oauthConfigured = Boolean(
    oauthProvidersQuery.data?.github || oauthProvidersQuery.data?.google
  )
  const oauthDisabledOnPlatform =
    oauthProvidersQuery.isSuccess && !oauthConfigured

  const oauthColumns = useMemo<ColumnDef<OAuthAccountSummary>[]>(
    () => [
      {
        accessorKey: 'provider',
        header: '登录渠道',
        cell: ({ row }) => (
          <StatusBadge domain='oauthProvider' value={row.original.provider} />
        ),
      },
      { accessorKey: 'email', header: '关联邮箱' },
      {
        accessorKey: 'created_at',
        header: '绑定时间',
        cell: ({ row }) => formatDateTime(row.original.created_at),
      },
      {
        id: 'actions',
        header: '操作',
        cell: ({ row: { original } }) => (
          <Button
            size='sm'
            variant='outline'
            disabled={!canUnlinkOAuth}
            title={
              canUnlinkOAuth
                ? undefined
                : '请先设置登录密码或绑定其他 OAuth 账号后再解绑唯一登录方式'
            }
            onClick={() => setUnlinkingOAuth(original)}
          >
            解绑
          </Button>
        ),
      },
    ],
    [canUnlinkOAuth]
  )

  return (
    <PageLayout
      title='账号与安全'
      description='修改个人显示名称与登录密码、管理所有活跃登录会话并查看已绑定的 OAuth 2.0 第三方登录方式。'
      actions={
        <Button variant='outline' onClick={() => void handleSignOut()}>
          <LogOut /> 退出登录
        </Button>
      }
    >
      <QueryContent query={meQuery}>
        {({ user, session, oauth_accounts }) => (
          <div className='space-y-6'>
            <div className='grid items-start gap-6 xl:grid-cols-2'>
              <SectionCard title='个人资料'>
                <DetailList
                  items={[
                    { label: '显示名称', value: user.name },
                    {
                      label: '邮箱',
                      value: (
                        <span className='inline-flex items-center gap-2'>
                          <span>{user.email}</span>
                          <Badge
                            variant={
                              user.email_verified ? 'secondary' : 'outline'
                            }
                          >
                            {user.email_verified ? '已验证' : '未验证'}
                          </Badge>
                        </span>
                      ),
                    },
                    {
                      label: '用户 ID',
                      value: <CopyableText value={user.id} />,
                    },
                    {
                      label: '注册时间',
                      value: formatDateTime(user.created_at),
                    },
                  ]}
                />
              </SectionCard>

              <SectionCard title='当前登录会话'>
                <DetailList
                  items={[
                    {
                      label: '会话 ID',
                      value: <CopyableText value={session.id} />,
                    },
                    {
                      label: '访问门户',
                      value:
                        session.audience === 'client'
                          ? '开发者门户'
                          : session.audience,
                    },
                    {
                      label: '登录时间',
                      value: formatDateTime(session.created_at),
                    },
                    {
                      label: '过期时间',
                      value: formatDateTime(session.expires_at),
                    },
                  ]}
                />
              </SectionCard>
            </div>

            {!user.email_verified && (
              <EmailVerificationCard email={user.email} />
            )}

            <AccountProfileSecurityCard
              key={`${user.id}:${user.name}`}
              initialName={user.name}
              title='修改个人资料与密码'
              description='更新显示名称或修改登录密码；改密时可选择立即吊销其他设备会话。'
              layout='grid'
              currentPasswordLabel='当前密码'
              currentPasswordDescription='修改密码时必填（仅通过 OAuth 首次设密可留空）。'
              newPasswordLabel='新密码（留空表示不修改）'
              newPasswordDescription='至少 8 个字符，最多 128 个字符。'
              revokeOthersLabel='保存后踢出其他设备上的活跃会话'
              revokeOthersDescription='勾选后将立即吊销除当前浏览器之外的所有登录会话。'
              submitLabel='保存资料与密码'
              refreshKeys={['client-me', 'client-sessions']}
              parseError={describeError}
              onSubmit={(input) => authApi.updateMe(input)}
              onSuccess={({ data, pending }) => {
                if (pending) toast.info('请求已受理，后台正在处理')
                else toast.success('账号资料已更新')
                setSession({
                  user: data.user,
                  session: data.session,
                  oauthAccounts: oauth_accounts,
                })
                if (data.revoked_other_sessions > 0) {
                  toast.info(
                    `已同时踢出 ${data.revoked_other_sessions} 个其他活跃会话`
                  )
                }
              }}
            />

            <ActiveSessionsCard
              query={sessionsQuery}
              description='查看当前账号名下所有未过期登录会话，发现异常登录可一键踢出。'
              allowRevokeCurrent
              confirmRevoke
              revokeLabel='踢出'
              currentActionLabel='退出当前会话'
              emptyText='暂无活跃会话记录。'
              refreshKeys={['client-sessions']}
              parseError={describeError}
              onRevokeSession={(item) => authApi.revokeSession(item.id)}
              onSessionRevoked={(item) => {
                if (item.current) {
                  queryClient.clear()
                  clearSession()
                  resetWorkspace()
                  void navigate({ to: '/sign-in' })
                }
              }}
            />

            <SectionCard
              title='已绑定的 OAuth 账号'
              description={
                oauthDisabledOnPlatform && oauth_accounts.length === 0
                  ? '当前平台暂未启用第三方 OAuth 登录。'
                  : !canUnlinkOAuth && oauth_accounts.length === 1
                    ? '当前未设置密码且仅绑定一个第三方登录方式，请先在上方设置登录密码后再解绑。'
                    : '管理当前账号关联的第三方 OAuth 登录方式。'
              }
            >
              {oauthDisabledOnPlatform && oauth_accounts.length === 0 ? (
                <p
                  data-testid='oauth-not-configured-hint'
                  className='text-sm text-[var(--text-muted)]'
                >
                  当前平台暂未启用 GitHub / Google 第三方登录
                </p>
              ) : (
                <DataGrid
                  rows={oauth_accounts}
                  columns={oauthColumns}
                  getRowId={(row) => row.id}
                  emptyText='当前账号暂未绑定 GitHub 或 Google OAuth 登录。'
                />
              )}
            </SectionCard>
          </div>
        )}
      </QueryContent>

      {unlinkingOAuth && (
        <ConfirmAction
          title='解绑第三方 OAuth 账号'
          description={`确认解绑 ${unlinkingOAuth.provider}（${unlinkingOAuth.email}）吗？解绑后将无法再通过该第三方账号直接登录。`}
          confirmText='确认解绑'
          destructive
          successText='OAuth 账号已解绑'
          refresh={['client-me']}
          onConfirm={() => authApi.unlinkOAuthAccount(unlinkingOAuth.id)}
          onClose={() => setUnlinkingOAuth(null)}
        />
      )}
    </PageLayout>
  )
}
