import { type ServiceTrialBody } from '@gateway/console-ui/lib/api-service'
import { type CustomerApiServiceView } from '@gateway/contracts/console-types'
import { http } from './client'
import { segment } from './shared'

export const servicesApi = {
  list: () => http.get<{ items: CustomerApiServiceView[] }>('/services'),
  runService: (orgId: string, body: ServiceTrialBody, signal: AbortSignal) =>
    http.postPlayground(
      `/orgs/${segment(orgId)}/playground/services`,
      body,
      signal
    ),
}
