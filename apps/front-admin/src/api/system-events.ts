import {
  type SystemEventService,
  type SystemEventView,
} from '@gateway/contracts/console-types'
import { http } from './client'
import { segment } from './shared'

export type SystemEventsCursor = {
  before_last_seen_at: string
  before_id: string
}

export const systemEventsApi = {
  list: (query?: {
    status?: 'OPEN' | 'RESOLVED'
    service?: SystemEventService
    limit?: number
    before_last_seen_at?: string
    before_id?: string
  }) =>
    http.get<{
      items: SystemEventView[]
      next_cursor: SystemEventsCursor | null
      total: number
    }>('/system-events', query),
  resolve: (eventId: string) =>
    http.post<{ event: SystemEventView }>(
      `/system-events/${segment(eventId)}/resolve`,
      {}
    ),
}
