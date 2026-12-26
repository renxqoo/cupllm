import { adminServer, errorReply, testSession } from '@/test-utils/admin-server'
import { renderApp } from '@/test-utils/render-app'
import { type ApiServiceView } from '@gateway/contracts/console-types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { useAuthStore } from '@/stores/auth-store'

vi.mock('@/api/client', async () => {
  const { http } = await import('@/test-utils/admin-server')
  return { http }
})

const SERVICE_ID = '91000000-0000-4000-8000-000000000001'
const ENDPOINT_ID = '91000000-0000-4000-8000-000000000002'
const CHANNEL_ID = '91000000-0000-4000-8000-000000000003'

const endpoint: ApiServiceView['endpoints'][number] = {
  model_id: ENDPOINT_ID,
  public_id: 'service:web-data:POST /company/{id}',
  method: 'POST',
  path: '/company/{id}',
  description: '查询企业',
  retry_safe: false,
  enabled: true,
  default_rpm_limit: null,
  prices: [],
}

const service: ApiServiceView = {
  id: SERVICE_ID,
  slug: 'web-data',
  name: '网页数据',
  description: '',
  enabled: true,
  created_at: '2026-12-26T00:00:00.000Z',
  channels: [{ channel_id: CHANNEL_ID, priority: 100, weight: 100 }],
  endpoints: [endpoint],
}

const channel = (id: string, name: string, provider_preset: string) => ({
  id,
  name,
  provider_preset,
  base_url: 'https://data.example.com',
  routing_policy: {},
  cost_multiplier_bps: 10000,
  soft_budget_usd_atoms: null,
  soft_budget_window: null,
  priority: 100,
  weight: 100,
  enabled: true,
  auto_disabled_reason: null,
  created_at: '2026-12-26T00:00:00.000Z',
})

describe('API services', () => {
  beforeEach(() => {
    adminServer.reset()
    useAuthStore.getState().setSession(testSession)
    adminServer.on('GET /services', () => ({ body: { items: [service] } }))
    adminServer.on('GET /channels', () => ({
      body: {
        items: [
          channel(CHANNEL_ID, '数据上游', 'http_api'),
          channel('91000000-0000-4000-8000-000000000004', '聊天上游', 'openai'),
        ],
      },
    }))
  })

  it('creates a service bound to an HTTP API channel only', async () => {
    adminServer.on('GET /services', () => ({ body: { items: [] } }))
    adminServer.on('POST /services', () => ({ status: 201, body: { service } }))
    const { screen } = await renderApp('/services')
    await userEvent.click(screen.getByRole('button', { name: '新建服务' }))
    await userEvent.fill(screen.getByLabelText('服务名称'), '网页数据')
    await userEvent.fill(screen.getByLabelText('服务标识'), 'web-data')
    expect(screen.getByText('聊天上游').query()).toBeNull()
    await userEvent.click(screen.getByRole('checkbox', { name: /数据上游/ }))
    await userEvent.fill(screen.getByLabelText('数据上游 优先级'), '200')
    await userEvent.click(screen.getByRole('button', { name: '保存' }))
    await expect
      .poll(() => adminServer.requestsTo('POST /services')[0]?.body)
      .toEqual({
        slug: 'web-data',
        name: '网页数据',
        description: '',
        enabled: true,
        channels: [{ channel_id: CHANNEL_ID, priority: 200, weight: 100 }],
      })
  })

  it('a new endpoint leads to pricing, and the price is sent per call', async () => {
    adminServer.on(`POST /services/${SERVICE_ID}/endpoints`, () => ({
      status: 201,
      body: { endpoint },
    }))
    adminServer.on('POST /pricing/versions', () => ({
      status: 201,
      body: { price_version: {} },
    }))
    const { screen } = await renderApp('/services')
    await expect.element(screen.getByText('未定价，不可调用')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: '新建接口' }))
    await userEvent.fill(screen.getByLabelText('路径'), 'company')
    await userEvent.click(screen.getByRole('button', { name: '保存' }))
    await expect
      .element(screen.getByText('请填写形如 /company/{id} 的路径'))
      .toBeVisible()
    await userEvent.fill(screen.getByLabelText('路径'), '/list')
    await userEvent.click(screen.getByRole('button', { name: '保存' }))

    await userEvent.fill(screen.getByLabelText('客户售价（每次）'), '0.0025')
    await userEvent.click(screen.getByRole('button', { name: '发布价格' }))
    await expect
      .poll(() => adminServer.requestsTo('POST /pricing/versions'))
      .toHaveLength(1)
    expect(
      adminServer.requestsTo('POST /pricing/versions')[0]?.body
    ).toMatchObject({
      model_id: ENDPOINT_ID,
      side: 'CUSTOMER',
      currency: 'USD',
      basis: 'REQUEST_COMPLETION',
      rates: { requests: { numerator: '2500000', denominator: '1' } },
      ceilings: { requests: '1' },
    })
    expect(
      adminServer.requestsTo(`POST /services/${SERVICE_ID}/endpoints`)[0]?.body
    ).toMatchObject({ method: 'GET', path: '/list', default_rpm_limit: null })
  })

  it('shows why a definition was refused and keeps the form', async () => {
    adminServer.on(`POST /services/${SERVICE_ID}/endpoints`, () =>
      errorReply(409, 'service_endpoint_exists')
    )
    const { screen } = await renderApp('/services')
    await userEvent.click(screen.getByRole('button', { name: '新建接口' }))
    await userEvent.fill(screen.getByLabelText('路径'), '/company/{name}')
    await userEvent.click(screen.getByRole('button', { name: '保存' }))
    await expect
      .element(screen.getByText('该服务已有会匹配相同请求的接口'))
      .toBeVisible()
    await expect
      .element(screen.getByLabelText('路径'))
      .toHaveValue('/company/{name}')
  })

  it('tries an endpoint with encoded path parameters and shows the answer and cost', async () => {
    const sent: unknown[] = []
    const original = globalThis.fetch
    const stub = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) => {
        if (input !== '/admin/v1/playground/services')
          return original(input, init)
        sent.push(JSON.parse(String(init?.body)))
        return Promise.resolve(
          Response.json(
            { company: 'Cup Ltd' },
            {
              headers: {
                'x-gateway-cost-decimal': '0.0025',
                'x-gateway-cost-currency': 'USD',
              },
            }
          )
        )
      })
    try {
      const { screen } = await renderApp('/services')
      await userEvent.click(
        screen.getByRole('button', { name: '试用 POST /company/{id}' })
      )
      const send = screen.getByRole('button', { name: '发送请求' })
      await userEvent.fill(screen.getByLabelText('API Key'), 'sk_test')
      await expect.element(send).toBeDisabled()
      await userEvent.fill(screen.getByLabelText('路径参数 id'), 'a b/c')
      await userEvent.fill(screen.getByLabelText('查询参数'), '?full=1')
      await userEvent.fill(
        screen.getByLabelText('请求体（JSON）'),
        '{{"q":"cup"}'
      )
      await userEvent.click(send)
      await expect.element(screen.getByText(/Cup Ltd/)).toBeVisible()
      await expect.element(screen.getByText(/费用.*0\.0025/)).toBeVisible()
      expect(sent).toMatchObject([
        {
          api_key: 'sk_test',
          service: 'web-data',
          method: 'POST',
          path: '/company/a%20b%2Fc',
          query: 'full=1',
        },
      ])
    } finally {
      stub.mockRestore()
    }
  })

  it('an HTTP API channel saves how its key is sent', async () => {
    adminServer.on('GET /providers/presets', () => ({
      body: {
        items: [
          {
            key: 'http_api',
            display_name: 'HTTP API',
            category: 'generic',
            default_base_url: 'https://api.example.com',
            description: 'Any HTTP API',
          },
        ],
        total: 1,
      },
    }))
    adminServer.on('POST /channels', () => ({
      status: 201,
      body: { channel: channel(CHANNEL_ID, '数据上游', 'http_api') },
    }))
    const { screen } = await renderApp('/channels')
    await userEvent.click(screen.getByRole('button', { name: '新建渠道' }))
    await userEvent.fill(screen.getByLabelText('渠道名称'), '数据上游')
    await userEvent.click(
      screen.getByRole('combobox', { name: '上游鉴权方式' })
    )
    await userEvent.click(screen.getByRole('option', { name: '自定义请求头' }))
    await userEvent.click(screen.getByRole('button', { name: '创建渠道' }))
    await expect
      .element(screen.getByText('请填写上游鉴权的请求头或参数名称'))
      .toBeVisible()
    await userEvent.fill(screen.getByLabelText('请求头名称'), 'X-Token')
    await userEvent.click(screen.getByRole('button', { name: '创建渠道' }))
    await expect
      .poll(() => adminServer.requestsTo('POST /channels')[0]?.body)
      .toMatchObject({
        provider_preset: 'http_api',
        routing_policy: { auth: { scheme: 'header', header_name: 'X-Token' } },
      })
  })
})
