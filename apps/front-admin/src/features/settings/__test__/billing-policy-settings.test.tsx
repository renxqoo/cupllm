import { adminServer, testSession } from '@/test-utils/admin-server'
import { renderApp } from '@/test-utils/render-app'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { useAuthStore } from '@/stores/auth-store'
import {
  parseBillingPolicyForm,
  readBillingPolicyForm,
} from '../billing-policy-helpers'

vi.mock('@/api/client', async () => {
  const { http } = await import('@/test-utils/admin-server')
  return { http }
})

describe('billing policy form', () => {
  it('shows the server defaults when nothing has been saved', () => {
    expect(readBillingPolicyForm({})).toEqual({
      reservation_input_safety_bps: '10000',
      reservation_output_segment_tokens: '1024',
      reservation_min_output_tokens: '512',
      unpaid_org_max_concurrency: '3',
      reservation_cache_recover_hits: '5',
      overdraft_topup_ratio_bps: '2000',
      overdraft_topup_hold_days: '7',
      reservation_session_evidence_mode: 'shadow',
      reservation_cache_mode: 'shadow',
      signup_bonus_ip_daily_limit: '3',
      unpaid_org_strict_input: true,
      signup_bonus_requires_verified_email: true,
      session_key_affinity_enabled: true,
    })
  })

  it.each([
    ['reservation_input_safety_bps', '9999'],
    ['reservation_input_safety_bps', '30001'],
    ['reservation_output_segment_tokens', '255'],
    ['reservation_output_segment_tokens', '16385'],
    ['reservation_min_output_tokens', '15'],
    ['unpaid_org_max_concurrency', ''],
    ['unpaid_org_max_concurrency', '2.5'],
    ['signup_bonus_ip_daily_limit', '0'],
    ['reservation_cache_recover_hits', '0'],
    ['overdraft_topup_ratio_bps', '5001'],
    ['overdraft_topup_hold_days', '181'],
  ] as const)('rejects %s = "%s"', (field, value) => {
    const form = readBillingPolicyForm({})
    expect(() => parseBillingPolicyForm(form)).not.toThrow()
    expect(() => parseBillingPolicyForm({ ...form, [field]: value })).toThrow()
  })

  it('accepts zero to turn output segments off', () => {
    const form = {
      ...readBillingPolicyForm({}),
      reservation_output_segment_tokens: '0',
    }
    expect(parseBillingPolicyForm(form).reservation_output_segment_tokens).toBe(
      0
    )
  })
})

describe('risk settings page', () => {
  beforeEach(() => {
    adminServer.reset()
    useAuthStore.getState().setSession(testSession)
  })

  it('saves the reservation and abuse limits the operator entered', async () => {
    let saved: Record<string, unknown> = {}
    adminServer.on('GET /settings', () => ({
      body: { settings: { unpaid_org_max_concurrency: 4 } },
    }))
    adminServer.on('PATCH /settings', ({ body }) => {
      saved = body as Record<string, unknown>
      return { body: { settings: saved } }
    })
    const { screen } = await renderApp('/settings/risk')

    const concurrency = screen.getByLabelText('未付费组织最大并发')
    await expect.element(concurrency).toHaveValue('4')
    await userEvent.fill(concurrency, '6')
    await userEvent.fill(screen.getByLabelText('最低有效输出 Token'), '256')
    await userEvent.click(
      screen.getByRole('switch', { name: '未付费组织严格预扣' })
    )
    await userEvent.click(screen.getByRole('button', { name: '保存风控策略' }))

    await vi.waitFor(() =>
      expect(saved).toMatchObject({
        unpaid_org_max_concurrency: 6,
        reservation_min_output_tokens: 256,
        reservation_input_safety_bps: 10_000,
        unpaid_org_strict_input: false,
        signup_bonus_requires_verified_email: true,
        signup_bonus_ip_daily_limit: 3,
      })
    )
  })

  it('saves an overdraft limit and warns when it exceeds the realized markup', async () => {
    let saved: Record<string, unknown> = {}
    adminServer.on('GET /settings', () => ({ body: { settings: {} } }))
    adminServer.on('GET /dashboard/overview', () => ({
      body: {
        reporting_summary: {
          currency: 'USD',
          net_customer_revenue_atoms: '1150',
          supplier_cost_atoms: '1000',
          gross_margin_atoms: '150',
          subsidy_atoms: '0',
          unconverted_currencies: [],
        },
      },
    }))
    adminServer.on('PATCH /settings', ({ body }) => {
      saved = body as Record<string, unknown>
      return { body: { settings: saved } }
    })
    const { screen } = await renderApp('/settings/risk')

    const warning = screen.getByText(/透支比例高于近 30 天的实际加价率/)
    await expect.element(warning).toBeVisible()
    await userEvent.fill(
      screen.getByLabelText('透支占净充值比例（基点）'),
      '1500'
    )
    await expect.element(warning).not.toBeInTheDocument()
    const limit = screen.getByLabelText('单个组织透支上限（USD）')
    await userEvent.fill(limit, '10.01')
    await userEvent.click(screen.getByRole('button', { name: '保存风控策略' }))
    await expect
      .element(screen.getByText('透支上限（USD）不能超过 $10'))
      .toBeVisible()
    expect(saved).toEqual({})
    await userEvent.fill(limit, '0.5')
    await userEvent.click(screen.getByRole('button', { name: '保存风控策略' }))
    await vi.waitFor(() =>
      expect(saved).toMatchObject({
        overdraft_limit_by_currency: {
          USD: '500000000',
          CNY: '0',
          POINTS: '0',
        },
        overdraft_daily_new_debt_limit_usd_atoms: '20000000000',
        overdraft_topup_ratio_bps: 1_500,
      })
    )
  })
})
