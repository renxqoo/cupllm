import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { channelsApi, servicesApi } from '@/api'
import { ConfirmAction } from '@gateway/console-ui/form'
import { useApiMutation } from '@gateway/console-ui/hooks/use-api-mutation'
import { EmptyState } from '@gateway/console-ui/page/empty-state'
import { QueryContent } from '@gateway/console-ui/page/query-content'
import { Button } from '@gateway/console-ui/ui/button'
import {
  type ApiServiceEndpointView,
  type ApiServiceView,
} from '@gateway/contracts/console-types'
import { Plus } from 'lucide-react'
import { describeError } from '@/lib/api-error'
import { SERVICE_CHANNEL_PRESET } from '@/lib/provider-presets'
import { useCurrencies } from '@/hooks/use-currencies'
import { PageLayout } from '@/components/page/page-layout'
import { ServiceCard } from './service-card'
import {
  ServiceEndpointDialog,
  ServiceFormDialog,
  ServicePriceDialog,
  ServiceTrialDialog,
} from './service-dialogs'

type OpenDialog =
  | { kind: 'service'; service: ApiServiceView | null }
  | { kind: 'delete-service'; service: ApiServiceView }
  | { kind: 'new-endpoint'; service: ApiServiceView }
  | {
      kind: 'edit' | 'price' | 'trial' | 'delete'
      service: ApiServiceView
      endpoint: ApiServiceEndpointView
    }

const REFRESH = ['admin-services', 'admin-models', 'admin-pricing-versions']

export function ServicesPage() {
  const { registry } = useCurrencies()
  const [dialog, setDialog] = useState<OpenDialog | null>(null)
  const close = () => setDialog(null)
  const servicesQuery = useQuery({
    queryKey: ['admin-services'],
    queryFn: () => servicesApi.list(),
  })
  const channelsQuery = useQuery({
    queryKey: ['admin-channels'],
    queryFn: () => channelsApi.list(),
  })
  const channels = useMemo(
    () =>
      (channelsQuery.data?.items ?? []).filter(
        (item) => item.provider_preset === SERVICE_CHANNEL_PRESET
      ),
    [channelsQuery.data?.items]
  )
  const channelNames = useMemo(
    () => new Map(channels.map((item) => [item.id, item.name])),
    [channels]
  )
  const toggle = useApiMutation({
    mutationFn: (input: {
      serviceId: string
      endpointId: string
      enabled: boolean
    }) =>
      servicesApi.updateEndpoint(input.serviceId, input.endpointId, {
        enabled: input.enabled,
      }),
    successText: '接口状态已更新',
    refresh: REFRESH,
    parseError: describeError,
  })

  return (
    <PageLayout
      title='API 服务'
      description='把搜索、数据等任意 HTTP API 开放给客户，按次或按返回数量计费。'
      actions={
        <Button onClick={() => setDialog({ kind: 'service', service: null })}>
          <Plus className='size-4' /> 新建服务
        </Button>
      }
    >
      <QueryContent query={servicesQuery} parseError={describeError}>
        {({ items }) =>
          items.length === 0 ? (
            <EmptyState
              title='还没有 API 服务'
              description='先新建 HTTP API 渠道并添加上游密钥，再新建服务和接口。'
            />
          ) : (
            items.map((service) => (
              <ServiceCard
                key={service.id}
                service={service}
                channelNames={channelNames}
                registry={registry}
                togglePending={toggle.isPending}
                onEdit={() => setDialog({ kind: 'service', service })}
                onDelete={() => setDialog({ kind: 'delete-service', service })}
                onAddEndpoint={() =>
                  setDialog({ kind: 'new-endpoint', service })
                }
                onToggleEndpoint={(endpoint, enabled) =>
                  toggle.mutate({
                    serviceId: service.id,
                    endpointId: endpoint.model_id,
                    enabled,
                  })
                }
                onEndpointAction={(kind, endpoint) =>
                  setDialog({ kind, service, endpoint })
                }
              />
            ))
          )
        }
      </QueryContent>

      {dialog?.kind === 'service' && (
        <ServiceFormDialog
          service={dialog.service}
          channels={channels}
          onClose={close}
        />
      )}
      {(dialog?.kind === 'new-endpoint' || dialog?.kind === 'edit') && (
        <ServiceEndpointDialog
          service={dialog.service}
          endpoint={dialog.kind === 'edit' ? dialog.endpoint : null}
          onClose={() =>
            setDialog((current) => (current === dialog ? null : current))
          }
          onCreated={(endpoint) =>
            setDialog({ kind: 'price', service: dialog.service, endpoint })
          }
        />
      )}
      {dialog?.kind === 'price' && (
        <ServicePriceDialog endpoint={dialog.endpoint} onClose={close} />
      )}
      {dialog?.kind === 'trial' && (
        <ServiceTrialDialog
          service={dialog.service}
          endpoint={dialog.endpoint}
          onClose={close}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmAction
          title='删除接口'
          description={`确定删除 ${dialog.endpoint.method} ${dialog.endpoint.path}？客户将立即无法调用，价格也会一并删除。`}
          confirmText='确认删除'
          successText='接口已删除'
          destructive
          refresh={REFRESH}
          parseError={describeError}
          onClose={close}
          onConfirm={() =>
            servicesApi.removeEndpoint(
              dialog.service.id,
              dialog.endpoint.model_id
            )
          }
        />
      )}
      {dialog?.kind === 'delete-service' && (
        <ConfirmAction
          title='删除服务'
          description={`确定删除服务「${dialog.service.name}」及其 ${dialog.service.endpoints.length} 个接口？客户将立即无法调用。`}
          confirmText='确认删除'
          successText='服务已删除'
          destructive
          refresh={REFRESH}
          parseError={describeError}
          onClose={close}
          onConfirm={() => servicesApi.remove(dialog.service.id)}
        />
      )}
    </PageLayout>
  )
}
