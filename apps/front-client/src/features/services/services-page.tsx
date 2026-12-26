import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { servicesApi } from '@/api'
import { ServiceTrial } from '@gateway/console-ui/display/service-trial'
import {
  formatServicePrice,
  serviceUrl,
} from '@gateway/console-ui/lib/api-service'
import { resolveGatewayPublicOrigin } from '@gateway/console-ui/lib/gateway-origin'
import { EmptyState } from '@gateway/console-ui/page/empty-state'
import { QueryContent } from '@gateway/console-ui/page/query-content'
import { SectionCard } from '@gateway/console-ui/page/section-card'
import { Button } from '@gateway/console-ui/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@gateway/console-ui/ui/dialog'
import {
  type CustomerApiServiceEndpointView,
  type CustomerApiServiceView,
} from '@gateway/contracts/console-types'
import { describeError } from '@/lib/api-error'
import { useCurrencies } from '@/hooks/use-currencies'
import { useWorkspace } from '@/hooks/use-workspace'
import { PageLayout } from '@/components/page/page-layout'

type Selection = {
  service: CustomerApiServiceView
  endpoint: CustomerApiServiceEndpointView
}

export function ServicesPage() {
  const { orgId } = useWorkspace()
  const { byCode } = useCurrencies()
  const [selected, setSelected] = useState<Selection | null>(null)
  const servicesQuery = useQuery({
    queryKey: ['client-services'],
    queryFn: () => servicesApi.list(),
  })
  const origin = resolveGatewayPublicOrigin(
    import.meta.env.VITE_GATEWAY_PUBLIC_URL
  )

  return (
    <PageLayout
      title='API 服务'
      description='搜索、数据等 HTTP 接口，使用现有 API Key 直接调用。仅在返回成功时计费，费用见「用量与明细」。'
    >
      <QueryContent query={servicesQuery} parseError={describeError}>
        {({ items }) =>
          items.length === 0 ? (
            <EmptyState
              title='暂无可用的 API 服务'
              description='平台开放服务后会显示在这里。'
            />
          ) : (
            items.map((service) => (
              <SectionCard
                key={service.slug}
                title={service.name}
                description={service.description || undefined}
              >
                <ul className='divide-y divide-[var(--border-subtle)]'>
                  {service.endpoints.map((endpoint) => (
                    <li
                      key={endpoint.model_id}
                      className='flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0'
                    >
                      <div className='min-w-0 flex-1 space-y-1'>
                        <div className='font-mono-tabular text-[12.5px] font-medium break-all'>
                          {endpoint.method}{' '}
                          {serviceUrl(service.slug, endpoint.path)}
                        </div>
                        {endpoint.description && (
                          <p className='text-[12.5px] whitespace-pre-line text-[var(--text-muted)]'>
                            {endpoint.description}
                          </p>
                        )}
                        {endpoint.default_rpm_limit !== null && (
                          <p className='text-[12px] text-[var(--text-muted)]'>
                            每分钟最多 {endpoint.default_rpm_limit} 次
                          </p>
                        )}
                      </div>
                      <div className='font-mono-tabular text-[12.5px]'>
                        {endpoint.prices.map((price) => (
                          <div key={price.currency}>
                            {formatServicePrice(price, byCode)}
                          </div>
                        ))}
                      </div>
                      <Button
                        size='sm'
                        variant='outline'
                        aria-label={`试用 ${endpoint.method} ${endpoint.path}`}
                        onClick={() => setSelected({ service, endpoint })}
                      >
                        试用与示例
                      </Button>
                    </li>
                  ))}
                </ul>
              </SectionCard>
            ))
          )
        }
      </QueryContent>
      {selected && orgId && (
        <Dialog open onOpenChange={(open) => !open && setSelected(null)}>
          <DialogContent className='max-h-[90svh] overflow-y-auto overscroll-contain sm:max-w-[680px]'>
            <DialogHeader>
              <DialogTitle>试用接口</DialogTitle>
              <DialogDescription>{selected.service.name}</DialogDescription>
            </DialogHeader>
            <ServiceTrial
              slug={selected.service.slug}
              endpoint={selected.endpoint}
              gatewayOrigin={origin}
              send={(body, signal) =>
                servicesApi.runService(orgId, body, signal)
              }
            />
          </DialogContent>
        </Dialog>
      )}
    </PageLayout>
  )
}
