import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { authApi } from '@/api'
import { AccountProfileSecurityCard } from '@gateway/console-ui/account/account-profile-security-card'
import { ActiveSessionsCard } from '@gateway/console-ui/account/active-sessions-card'
import { CopyableText } from '@gateway/console-ui/display/copyable-text'
import { formatDateTime } from '@gateway/console-ui/lib/datetime'
import { SectionCard } from '@gateway/console-ui/page/section-card'
import { Badge } from '@gateway/console-ui/ui/badge'
import { Button } from '@gateway/console-ui/ui/button'
import { LogOut, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { useAuthStore } from '@/stores/auth-store'
import { describeError } from '@/lib/api-error'
import { PageLayout } from '@/components/page/page-layout'
import { SignOutDialog } from '@/components/sign-out-dialog'

export function AccountPage() {
  const navigate = useNavigate()
  const session = useAuthStore((state) => state.session)
  const setSession = useAuthStore((state) => state.setSession)
  const clearSession = useAuthStore((state) => state.clear)
  const [signingOut, setSigningOut] = useState(false)

  const sessionsQuery = useQuery({
    queryKey: ['admin-auth-sessions'],
    queryFn: () => authApi.listSessions(),
    enabled: Boolean(session),
  })

  if (!session) return null

  return (
    <PageLayout
      title='管理员会话与账号安全'
      description='管理个人昵称、登录密码与名下活跃会话；采用 HttpOnly Host-Only Cookie 会话认证。'
      actions={
        <Button
          type='button'
          variant='outline'
          onClick={() => setSigningOut(true)}
          className='border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] font-semibold text-[var(--status-danger)] hover:bg-[var(--status-danger-bg)] hover:text-[var(--status-danger)] hover:opacity-90'
        >
          <LogOut className='size-4' aria-hidden='true' />
          <span>退出登录</span>
        </Button>
      }
    >
      <div className='grid grid-cols-1 items-stretch gap-6 lg:grid-cols-2'>
        <SectionCard
          title='当前登录信息'
          actions={
            <Badge variant='success' className='gap-1.5'>
              <span
                aria-hidden='true'
                className='size-1.5 rounded-full bg-[var(--status-success)]'
              />
              <span>HttpOnly Cookie</span>
            </Badge>
          }
          className='h-full'
        >
          <div className='divide-y divide-[var(--border-subtle)] text-[13px]'>
            <div className='flex items-center justify-between gap-4 py-3 first:pt-0'>
              <span className='shrink-0 text-[var(--text-muted)]'>名称</span>
              <span className='font-semibold text-[var(--text-primary)]'>
                {session.user.name}
              </span>
            </div>
            <div className='flex items-center justify-between gap-4 py-3'>
              <span className='shrink-0 text-[var(--text-muted)]'>邮箱</span>
              <span className='font-mono-tabular text-[12.5px] font-medium text-[var(--text-primary)]'>
                {session.user.email}
              </span>
            </div>
            <div className='flex items-center justify-between gap-4 py-3'>
              <span className='shrink-0 text-[var(--text-muted)]'>角色</span>
              <Badge
                variant={
                  session.user.role === 'SUPER_ADMIN' ? 'brand' : 'secondary'
                }
                className='font-mono-tabular'
              >
                {session.user.role}
              </Badge>
            </div>
            <div className='flex items-center justify-between gap-4 py-3'>
              <span className='shrink-0 text-[var(--text-muted)]'>
                认证机制
              </span>
              <span className='inline-flex items-center gap-1.5 text-[12.5px] text-[var(--text-secondary)]'>
                <ShieldCheck
                  className='size-3.5 text-[var(--status-success)]'
                  aria-hidden='true'
                />
                Host-Only Secure Cookie
              </span>
            </div>
            <div className='flex items-center justify-between gap-4 py-3'>
              <span className='shrink-0 text-[var(--text-muted)]'>用户 ID</span>
              <CopyableText
                value={session.user.id}
                className='max-w-none text-[var(--text-secondary)]'
              />
            </div>
            <div className='flex items-center justify-between gap-4 py-3'>
              <span className='shrink-0 text-[var(--text-muted)]'>会话 ID</span>
              <CopyableText
                value={session.session.id}
                className='max-w-none text-[var(--text-secondary)]'
              />
            </div>
            <div className='flex items-center justify-between gap-4 py-3 last:pb-0'>
              <span className='shrink-0 text-[var(--text-muted)]'>
                签发 / 过期时间
              </span>
              <span className='font-mono-tabular text-right text-[12px] text-[var(--text-secondary)]'>
                {formatDateTime(session.session.created_at)} ·{' '}
                {formatDateTime(session.session.expires_at)}
              </span>
            </div>
          </div>
        </SectionCard>

        <AccountProfileSecurityCard
          key={`${session.user.id}:${session.user.name}`}
          initialName={session.user.name}
          title='修改昵称与密码'
          layout='stacked'
          className='h-full'
          currentPasswordLabel='当前密码（改密必填）'
          currentPasswordPlaceholder='输入当前登录密码以验证身份'
          newPasswordLabel='新密码（至少 8 位，留空不改）'
          newPasswordPlaceholder='留空则仅更新显示名称'
          revokeOthersLabel='保存后吊销其他所有活跃会话'
          revokeOthersDescription='仅保留当前浏览器会话，强制其他设备重新登录。'
          submitLabel='保存账号变更'
          submittingLabel='保存中…'
          showSaveIcon
          requireCurrentPasswordOnChange
          requireChangeBeforeSubmit
          omitUnchangedName
          refreshKeys={['admin-auth-sessions']}
          parseError={describeError}
          onSubmit={(input) => authApi.updateMe(input)}
          onSuccess={({ data }) => {
            setSession({ user: data.user, session: data.session })
            const revokedHint =
              data.revoked_other_sessions > 0
                ? `，并已踢出其他 ${data.revoked_other_sessions} 个会话`
                : ''
            toast.success(
              `${data.password_updated ? '密码与账号信息已更新' : '账号信息已更新'}${revokedHint}`
            )
          }}
        />
      </div>

      <ActiveSessionsCard
        query={sessionsQuery}
        showAudience
        showCountBadge
        headerHint='Host-Only Secure Cookie 绑定域名校验'
        allowRevokeCurrent={false}
        confirmRevoke={false}
        allowRevokeAllOthers
        revokeLabel='踢出会话'
        revokingLabel='踢出中…'
        currentStaticLabel='当前设备'
        emptyText='当前账号下没有其他未过期的登录会话。'
        refreshKeys={['admin-auth-sessions']}
        parseError={describeError}
        onRevokeSession={(item) => authApi.revokeSession(item.id)}
        onSessionRevoked={(item) => {
          if (item.id === session.session.id) {
            clearSession()
            toast.info('当前会话已注销，请重新登录')
            void navigate({ to: '/sign-in' })
            return
          }
          toast.success('已踢出指定活跃会话')
        }}
      />

      <SignOutDialog open={signingOut} onOpenChange={setSigningOut} />
    </PageLayout>
  )
}
