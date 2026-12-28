import { Link, useLocation } from '@tanstack/react-router'
import { Logo } from '@gateway/console-ui/chrome/logo'
import { cn } from '@gateway/console-ui/lib/utils'
import { Badge } from '@gateway/console-ui/ui/badge'
import { Button } from '@gateway/console-ui/ui/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@gateway/console-ui/ui/select'
import { Plus } from 'lucide-react'
import { useWorkspace } from '@/hooks/use-workspace'
import { getVisibleClientNavGroups } from './nav-items'

export type ClientSidebarProps = {
  onNavigate?: () => void
  onCreateOrg: () => void
}

export function ClientSidebar({ onNavigate, onCreateOrg }: ClientSidebarProps) {
  const { pathname } = useLocation()
  const workspace = useWorkspace()
  const personalOrgs = workspace.orgs.filter((org) => org.kind === 'PERSONAL')
  const teamOrgs = workspace.orgs.filter((org) => org.kind === 'TEAM')
  const visibleNavGroups = getVisibleClientNavGroups({
    isTeamMember: workspace.isTeamMember,
    isPersonal: workspace.isPersonal,
  })

  return (
    <div className='flex h-full flex-col gap-4 bg-[var(--bg-sidebar)] p-4'>
      <Link
        to='/'
        onClick={onNavigate}
        className='flex items-center gap-2.5 px-1 font-semibold tracking-tight'
      >
        <Logo />
        <div className='min-w-0'>
          <div className='truncate text-[14px] font-bold tracking-tight text-[var(--text-primary)]'>
            Super Token Gateway
          </div>
          <div className='text-[11px] font-normal text-[var(--text-muted)]'>
            开发者门户
          </div>
        </div>
      </Link>

      <div className='space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 shadow-xs'>
        <div className='flex items-center justify-between gap-2'>
          <span className='text-[11px] font-medium text-[var(--text-muted)]'>
            当前计费账户
          </span>
          {workspace.org && (
            <Badge variant='brand' className='h-4 px-1.5 text-[10px]'>
              {workspace.isPersonal ? '个人空间' : '组织账户'}
            </Badge>
          )}
        </div>
        {workspace.orgs.length > 0 ? (
          <Select
            value={workspace.orgId ?? undefined}
            onValueChange={(value) => workspace.setOrg(value)}
          >
            <SelectTrigger aria-label='切换账户' className='h-8 w-full text-xs'>
              <SelectValue placeholder='选择账户' />
            </SelectTrigger>
            <SelectContent>
              {personalOrgs.length > 0 && (
                <SelectGroup>
                  <SelectLabel>个人账户</SelectLabel>
                  {personalOrgs.map((org) => (
                    <SelectItem key={org.id} value={org.id}>
                      {org.name} · {org.settlement_currency}
                    </SelectItem>
                  ))}
                </SelectGroup>
              )}
              {teamOrgs.length > 0 && (
                <SelectGroup>
                  <SelectLabel>组织账户</SelectLabel>
                  {teamOrgs.map((org) => (
                    <SelectItem key={org.id} value={org.id}>
                      {org.name} · {org.settlement_currency}
                      {org.member_role === 'MEMBER'
                        ? org.my_allocation
                          ? '（组织配额）'
                          : '（无配额）'
                        : ''}
                    </SelectItem>
                  ))}
                </SelectGroup>
              )}
            </SelectContent>
          </Select>
        ) : (
          <div className='text-xs text-[var(--text-muted)]'>加载工作空间…</div>
        )}
        {workspace.onboardingMode !== 'ADMIN_ONLY' &&
          workspace.isPersonal &&
          !workspace.hasOwnedTeamOrg && (
            <Button
              type='button'
              size='sm'
              variant='soft'
              className='h-7 w-full justify-start gap-1.5 text-xs'
              onClick={() => {
                onNavigate?.()
                onCreateOrg()
              }}
            >
              <Plus className='size-3.5' />
              {workspace.onboardingMode === 'AUTO'
                ? '开通组织账户'
                : '申请开通组织'}
            </Button>
          )}
      </div>

      <nav className='flex-1 space-y-5 overflow-y-auto'>
        {visibleNavGroups.map((group) => (
          <div key={group.title} className='space-y-1'>
            <div className='px-2.5 text-xs font-semibold tracking-wide text-[var(--text-muted)] uppercase'>
              {group.title}
            </div>
            {group.items.map((item) => {
              const Icon = item.icon
              const active =
                item.url === '/'
                  ? pathname === '/'
                  : pathname === item.url || pathname.startsWith(`${item.url}/`)
              return (
                <Link
                  key={item.url}
                  to={item.url}
                  data-active={active}
                  onClick={onNavigate}
                  className={cn(
                    'nav-item-rail flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors',
                    active
                      ? 'bg-[var(--bg-sidebar-active)] font-semibold text-[var(--text-sidebar-active)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-muted)] hover:text-[var(--text-primary)]'
                  )}
                >
                  <Icon className='size-[17px] shrink-0' />
                  <span className='truncate'>{item.title}</span>
                </Link>
              )
            })}
          </div>
        ))}
      </nav>
    </div>
  )
}
