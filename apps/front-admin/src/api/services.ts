import { type ServiceTrialBody } from '@gateway/console-ui/lib/api-service'
import {
  type ApiServiceEndpointView,
  type ApiServiceView,
} from '@gateway/contracts/console-types'
import { http } from './client'
import { segment } from './shared'

export type ServiceChannelInput = {
  channel_id: string
  priority: number
  weight: number
}

export type CreateServiceInput = {
  slug: string
  name: string
  description: string
  enabled: boolean
  channels: ServiceChannelInput[]
}

export type UpdateServiceInput = Partial<Omit<CreateServiceInput, 'slug'>>

export type UpdateServiceEndpointInput = {
  description?: string
  retry_safe?: boolean
  enabled?: boolean
  default_rpm_limit?: number | null
}

export type CreateServiceEndpointInput = UpdateServiceEndpointInput & {
  method: string
  path: string
}

const endpoints = (serviceId: string) =>
  `/services/${segment(serviceId)}/endpoints`

export const servicesApi = {
  list: () => http.get<{ items: ApiServiceView[] }>('/services'),
  create: (body: CreateServiceInput) =>
    http.post<{ service: ApiServiceView }>('/services', body),
  update: (serviceId: string, body: UpdateServiceInput) =>
    http.patch<{ service: ApiServiceView }>(
      `/services/${segment(serviceId)}`,
      body
    ),
  remove: (serviceId: string) =>
    http.delete<{ deleted: boolean }>(`/services/${segment(serviceId)}`),
  createEndpoint: (serviceId: string, body: CreateServiceEndpointInput) =>
    http.post<{ endpoint: ApiServiceEndpointView }>(endpoints(serviceId), body),
  updateEndpoint: (
    serviceId: string,
    endpointId: string,
    body: UpdateServiceEndpointInput
  ) =>
    http.patch<{ endpoint: ApiServiceEndpointView }>(
      `${endpoints(serviceId)}/${segment(endpointId)}`,
      body
    ),
  removeEndpoint: (serviceId: string, endpointId: string) =>
    http.delete<{ deleted: boolean }>(
      `${endpoints(serviceId)}/${segment(endpointId)}`
    ),
  runService: (body: ServiceTrialBody, signal: AbortSignal) =>
    http.postPlayground('/playground/services', body, signal),
}
