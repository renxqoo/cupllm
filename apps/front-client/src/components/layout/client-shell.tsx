import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import { authApi, billingApi } from '@/api'
import { SkipToMain } from '@gateway/console-ui/chrome/skip-to-main'
import { ThemeSwitch } from '@gateway/console-ui/chrome/theme-switch'
import { Amount } from '@gateway/console-ui/display/amount'
import { resetCurrencyRegistry } from '@gateway/console-ui/lib/currency-registry'
import { currencyBadgeLabel } from '@gateway/console-ui/lib/money'
import { cn } from '@gateway/console-ui/lib/utils'
import { Badge } from '@gateway/console-ui/ui/badge'
import { Button } from '@gateway/console-ui/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@gateway/console-ui/ui/dropdown-menu'
import { Sheet, SheetContent, SheetTitle } from '@gateway/console-ui/ui/sheet'
import {
  AlertTriangle,
  Command,
  LogOut,
  Menu,
  Shield,
  Wallet,
} from 'lucide-react'
import { useAuthStore } from '@/stores/auth-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { statusLabel } from '@/lib/status'
import { useCurrencies } from '@/hooks/use-currencies'
import { useWorkspace } from '@/hooks/use-workspace'
import { FrozenDebtBanner } from '@/components/display/frozen-debt-banner'
import { ClientCommandPalette } from './client-command-palette'
import { ClientSidebar } from './client-sidebar'
import { EnterpriseApplicationDialog } from './enterprise-application-dialog'

export function ClientShell() {
  const [mobileOpen, setMobileOpen] = useState(false)
  const [cmdOpen, setCmdOpen] = useState(false)
  const [creatingOrg, setCreatingOrg] = useState(false)
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const session = useAuthStore((state) => state.session)
  const clearSession = useAuthStore((state) => state.clear)
  const resetWorkspace = useWorkspaceStore((state) => state.reset)
  const workspace = useWorkspace()
  const { byCode } = useCurrencies()
  const isWidePage = pathname === '/playground'

  const walletQuery = useQuery({
    queryKey: ['client-wallet', workspace.orgId],
    queryFn: () => billingApi.getWallet(workspace.orgId!),
    enabled: Boolean(workspace.orgId) && !workspace.isTeamMember,
  })

  async function handleSignOut() {
    const activeSessionId = useAuthStore.getState().session?.session.id
    await authApi.logout().catch(() => undefined)
    if (useAuthStore.getState().session?.session.id !== activeSessionId) return
    queryClient.clear()
    clearSession()
    resetWorkspace()
    resetCurrencyRegistry()
    void navigate({ to: '/sign-in' })
  }

  const wallet = workspace.isTeamMember ? undefined : walletQuery.data
  const memberAlloc = workspace.isTeamMember
    ? (workspace.org?.my_allocation ?? null)
    : null

  return (
    <div className='flex min-h-svh w-full bg-[var(--bg-canvas)] text-[var(--text-primary)]'>
      <SkipToMain />
      <aside className='hidden w-[var(--sidebar-width-token)] shrink-0 border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] lg:block'>
        <div className='sticky top-0 h-svh'>
          <ClientSidebar onCreateOrg={() => setCreatingOrg(true)} />
        </div>
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side='left' className='w-64 p-0'>
          <SheetTitle className='sr-only'>导航菜单</SheetTitle>
          <ClientSidebar
            onNavigate={() => setMobileOpen(false)}
            onCreateOrg={() => setCreatingOrg(true)}
          />
        </SheetContent>
      </Sheet>

      <div className='flex min-w-0 flex-1 flex-col'>
        <header className='sticky top-0 z-20 flex h-14 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 px-4 backdrop-blur-md lg:px-6'>
          <div className='flex items-center gap-2'>
            <Button
              variant='ghost'
              size='icon'
              className='lg:hidden'
              aria-label='打开导航'
              onClick={() => setMobileOpen(true)}
            >
              <Menu className='size-5' />
            </Button>
            <Button
              variant='outline'
              size='sm'
              className='hidden gap-2 text-[var(--text-muted)] sm:inline-flex'
              onClick={() => setCmdOpen(true)}
            >
              <Command className='size-3.5' />
              <span>快速跳转</span>
              <kbd className='rounded bg-[var(--bg-surface-muted)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]'>
                ⌘K
              </kbd>
            </Button>
          </div>

          <div className='flex items-center gap-2'>
            {workspace.isTeamMember ? (
              <Link
                to='/organization'
                className='inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface-muted)]'
              >
                <Wallet className='size-3.5 text-[var(--brand-primary)]' />
                {memberAlloc ? (
                  BigInt(memberAlloc.overspent_atoms ?? '0') > 0n ||
                  BigInt(memberAlloc.spent_atoms) >
                    BigInt(memberAlloc.allocated_atoms) ? (
                    <>
                      <span className='text-[var(--status-danger)]'>
                        配额已超支
                      </span>
                      <Amount
                        atoms={
                          memberAlloc.overspent_atoms ??
                          (
                            BigInt(memberAlloc.spent_atoms) -
                            BigInt(memberAlloc.allocated_atoms)
                          ).toString()
                        }
                        currency={memberAlloc.currency}
                        className='font-mono-tabular font-semibold text-[var(--status-danger)]'
                      />
                    </>
                  ) : (
                    <>
                      <span className='text-[var(--text-secondary)]'>
                        组织配额剩余
                      </span>
                      <Amount
                        atoms={memberAlloc.remaining_atoms}
                        currency={memberAlloc.currency}
                        className='font-mono-tabular font-semibold'
                      />
                    </>
                  )
                ) : (
                  <span>暂无组织配额</span>
                )}
              </Link>
            ) : (
              wallet && (
                <Link
                  to='/billing'
                  search={{ tab: wallet.frozen_debt ? 'topup' : undefined }}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors',
                    wallet.frozen_debt
                      ? 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger)] hover:opacity-90'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-muted)]'
                  )}
                >
                  {wallet.frozen_debt ? (
                    <AlertTriangle className='size-3.5 shrink-0' />
                  ) : (
                    <Wallet className='size-3.5 text-[var(--brand-primary)]' />
                  )}
                  <span
                    className={
                      wallet.frozen_debt
                        ? undefined
                        : 'text-[var(--text-secondary)]'
                    }
                  >
                    {wallet.frozen_debt ? '欠款冻结' : '可用余额'}
                  </span>
                  <Amount
                    atoms={
                      wallet.frozen_debt
                        ? wallet.cash_atoms
                        : wallet.available_atoms
                    }
                    currency={wallet.currency}
                    className='font-mono-tabular font-semibold'
                  />
                </Link>
              )
            )}
            {workspace.org && !wallet && !memberAlloc && (
              <Badge
                variant='outline'
                className='hidden font-mono sm:inline-flex'
              >
                {currencyBadgeLabel(workspace.org.settlement_currency, byCode)}
              </Badge>
            )}
            {workspace.org && !workspace.isPersonal && (
              <Badge variant='secondary' className='hidden md:inline-flex'>
                {statusLabel('orgRole', workspace.role)}
              </Badge>
            )}
            <ThemeSwitch />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant='ghost' size='sm' className='gap-2'>
                  <span className='flex size-6 items-center justify-center rounded-full bg-[var(--brand-soft)] text-xs font-semibold text-[var(--brand-on-soft)]'>
                    {(session?.user.name || 'U').slice(0, 1).toUpperCase()}
                  </span>
                  <span className='hidden max-w-28 truncate sm:inline'>
                    {session?.user.name}
                  </span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end' className='w-56'>
                <DropdownMenuLabel>
                  <div className='truncate font-medium text-[var(--text-primary)]'>
                    {session?.user.name}
                  </div>
                  <div className='truncate text-xs font-normal text-[var(--text-muted)]'>
                    {session?.user.email}
                  </div>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild>
                  <Link to='/account'>
                    <Shield className='mr-2 size-4' />
                    账号与安全
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => void handleSignOut()}>
                  <LogOut className='mr-2 size-4' />
                  退出登录
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        <main
          id='content'
          className={cn(
            'w-full flex-1 p-4 lg:p-6',
            !isWidePage && 'mx-auto max-w-7xl'
          )}
        >
          <FrozenDebtBanner
            wallet={wallet}
            onTopUp={() =>
              void navigate({ to: '/billing', search: { tab: 'topup' } })
            }
          />
          <Outlet />
        </main>
      </div>

      <ClientCommandPalette
        open={cmdOpen}
        onOpenChange={setCmdOpen}
        isTeamMember={workspace.isTeamMember}
        isPersonal={workspace.isPersonal}
      />

      {creatingOrg && (
        <EnterpriseApplicationDialog
          mode={workspace.onboardingMode}
          onCreated={(org) => {
            workspace.setOrg(org.id)
          }}
          onClose={() => setCreatingOrg(false)}
        />
      )}
    </div>
  )
}
