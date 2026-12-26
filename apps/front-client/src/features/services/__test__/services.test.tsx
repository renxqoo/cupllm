import '@/styles/index.css'
import { clientServer, testSession } from '@/test-utils/client-server'
import { renderApp } from '@/test-utils/render-app'
import { type CustomerApiServiceView } from '@gateway/contracts/console-types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { useAuthStore } from '@/stores/auth-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

vi.mock('@/api/client', async () => {
  const { http } = await import('@/test-utils/client-server')
  return { clientApiOrigin: '', http }
})

const orgId = '20000000-0000-4000-8000-000000000001'
const service: CustomerApiServiceView = {
  slug: 'web-data',
  name: '网页数据',
  description: '',
  endpoints: [
    {
      model_id: '30000000-0000-4000-8000-000000000001',
      public_id: 'service:web-data:GET /company/{id}',
      method: 'GET',
      path: '/company/{id}',
      description: '查询企业',
      default_rpm_limit: 60,
      prices: [
        {
          currency: 'USD',
          per_call: '0.0025',
          formula: null,
          unit_label: null,
        },
      ],
    },
  ],
}

describe('customer API services', () => {
  beforeEach(() => {
    clientServer.reset()
    useWorkspaceStore.getState().reset()
    useAuthStore.getState().setSession(testSession)
    useWorkspaceStore.getState().setOrg(orgId)
    clientServer.on('GET /orgs', () => ({
      body: {
        items: [
          {
            id: orgId,
            name: 'Alice',
            slug: 'alice',
            kind: 'PERSONAL',
            settlement_currency: 'USD',
            referral_code: null,
            referred_by_org_id: null,
            min_balance_atoms: '0',
            max_concurrency: 20,
            disabled: false,
            created_at: '2026-12-01T00:00:00.000Z',
            member_role: 'OWNER',
          },
        ],
      },
    }))
    clientServer.on('GET /services', () => ({ body: { items: [service] } }))
  })

  it('shows the price per call and tries an endpoint for the current organization', async () => {
    const sent: unknown[] = []
    const original = globalThis.fetch
    const stub = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) => {
        if (input !== `/api/v1/orgs/${orgId}/playground/services`)
          return original(input, init)
        sent.push(JSON.parse(String(init?.body)))
        return Promise.resolve(Response.json({ company: 'Cup Ltd' }))
      })
    try {
      const { screen } = await renderApp('/services')
      await expect
        .element(screen.getByText('GET /v1/services/web-data/company/{id}'))
        .toBeVisible()
      await expect.element(screen.getByText(/0\.0025.*次/)).toBeVisible()
      await userEvent.click(
        screen.getByRole('button', { name: '试用 GET /company/{id}' })
      )
      await userEvent.fill(screen.getByLabelText('API Key'), 'sk_test')
      await userEvent.fill(screen.getByLabelText('路径参数 id'), '42')
      await userEvent.click(screen.getByRole('button', { name: '发送请求' }))
      await expect.element(screen.getByText(/Cup Ltd/)).toBeVisible()
      expect(sent).toEqual([
        {
          api_key: 'sk_test',
          service: 'web-data',
          method: 'GET',
          path: '/company/42',
          query: '',
          body: '',
        },
      ])
    } finally {
      stub.mockRestore()
    }
  })

  it('offers service endpoints as a filter for request logs', async () => {
    clientServer.on('GET /models', () => ({ body: { items: [] } }))
    const { screen } = await renderApp('/logs')
    await userEvent.click(screen.getByRole('combobox', { name: '按模型筛选' }))
    await expect
      .element(
        screen.getByRole('option', {
          name: 'service:web-data:GET /company/{id}',
        })
      )
      .toBeVisible()
  })
})
