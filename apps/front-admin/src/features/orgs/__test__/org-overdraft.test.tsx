import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { adminServer, testSession } from '@/test-utils/admin-server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { type AdminOrg } from '@/api/orgs'
import { useAuthStore } from '@/stores/auth-store'
import { OrgRiskControlPanel } from '../org-risk-control-panel'

vi.mock('@/api/client', async () => {
  const { http } = await import('@/test-utils/admin-server')
  return { http }
})

const org: AdminOrg = {
  id: '01960000-0000-7000-8000-000000000001',
  name: 'Acme',
  slug: 'acme',
  kind: 'TEAM',
  settlement_currency: 'USD',
  referral_code: 'ACME',
  referred_by_org_id: null,
  min_balance_atoms: '0',
  max_concurrency: 10,
  disabled: false,
  created_at: '2026-01-01T00:00:00Z',
  cash_atoms: '0',
  balance_version: '1',
  frozen_debt: false,
}

describe('organization overdraft limit', () => {
  beforeEach(() => {
    adminServer.reset()
    useAuthStore.getState().setSession(testSession)
  })

  it.each([
    [null, '跟随全局规则', null],
    ['0', '禁止透支', '0'],
    ['2000000000', '自定义上限', '2000000000'],
  ])('keeps %s when other fields are saved', async (stored, label, sent) => {
    let saved: Record<string, unknown> = {}
    adminServer.on(`PATCH /orgs/${org.id}`, ({ body }) => {
      saved = body as Record<string, unknown>
      return { body: { organization: org } }
    })
    const screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <OrgRiskControlPanel org={{ ...org, overdraft_limit_atoms: stored }} />
      </QueryClientProvider>
    )
    await expect
      .element(screen.getByLabelText('透支上限（USD）'))
      .toHaveTextContent(label)
    await userEvent.click(
      screen.getByRole('button', { name: '保存组织风控配置' })
    )
    await vi.waitFor(() =>
      expect(saved).toHaveProperty('overdraft_limit_atoms', sent)
    )
  })
})
