import { adminServer, testSession } from '@/test-utils/admin-server'
import { renderApp } from '@/test-utils/render-app'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { useAuthStore } from '@/stores/auth-store'

vi.mock('@/api/client', async () => {
  const { http } = await import('@/test-utils/admin-server')
  return { http }
})

const eventId = '91919191-9191-4919-8919-919191919101'
const lostCharge = {
  id: eventId,
  service: 'billing',
  code: 'settlement_lost',
  severity: 'ERROR',
  subject: '92929292-9292-4929-8929-929292929201',
  message: 'Connection closed',
  detail: { error_code: 'SETTLEMENT_ERROR' },
  occurrences: 3,
  first_seen_at: '2026-12-26T08:00:00.000Z',
  last_seen_at: '2026-12-27T08:00:00.000Z',
  resolved_at: null,
  resolved_by_user_id: null,
}

describe('System events', () => {
  beforeEach(() => {
    adminServer.reset()
    useAuthStore.getState().setSession(testSession)
  })

  it('explains an event in plain words and removes it once it is marked as handled', async () => {
    let open = [lostCharge]
    adminServer.on('GET /system-events', () => ({
      body: { items: open, next_cursor: null, total: open.length },
    }))
    adminServer.on(`POST /system-events/${eventId}/resolve`, () => {
      open = []
      return { body: { event: lostCharge } }
    })

    const { screen } = await renderApp('/system-events')
    await expect
      .element(screen.getByText('费用未能入账且未能保存'))
      .toBeVisible()
    expect(
      adminServer.requestsTo('GET /system-events')[0]?.params
    ).toMatchObject({ status: 'OPEN' })

    await userEvent.click(screen.getByRole('button', { name: '详情' }))
    await expect.element(screen.getByText('处理建议')).toBeVisible()
    await expect.element(screen.getByText('Connection closed')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: '标记为已处理' }))

    await expect
      .element(screen.getByText('没有符合条件的系统事件。'))
      .toBeVisible()
    expect(
      adminServer.requestsTo(`POST /system-events/${eventId}/resolve`)
    ).toHaveLength(1)
  })

  it('names the background job of a failed job instead of its internal key', async () => {
    adminServer.on('GET /system-events', () => ({
      body: {
        items: [
          {
            ...lostCharge,
            service: 'worker',
            code: 'worker_job_failed',
            subject: 'asyncTasks',
          },
        ],
        next_cursor: null,
        total: 1,
      },
    }))
    const { screen } = await renderApp('/system-events')
    await expect.element(screen.getByText('异步任务处理')).toBeVisible()
  })
})
