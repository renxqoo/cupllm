import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { marketplaceApi, servicesApi } from '@/api'
import { useWorkspace } from './use-workspace'

export type CallableItem = {
  id: string
  public_id: string
  name: string
}

export function useCallableItems(): CallableItem[] {
  const { currency } = useWorkspace()
  const modelsQuery = useQuery({
    queryKey: ['client-models', currency],
    queryFn: () => marketplaceApi.listModels({ currency }),
  })
  const servicesQuery = useQuery({
    queryKey: ['client-services'],
    queryFn: () => servicesApi.list(),
  })
  return useMemo(
    () => [
      ...(modelsQuery.data?.items ?? []).map((model) => ({
        id: model.id,
        public_id: model.public_id,
        name: model.display_name || model.public_id,
      })),
      ...(servicesQuery.data?.items ?? []).flatMap((service) =>
        service.endpoints.map((endpoint) => ({
          id: endpoint.model_id,
          public_id: endpoint.public_id,
          name: `${service.name} · ${endpoint.method} ${endpoint.path}`,
        }))
      ),
    ],
    [modelsQuery.data, servicesQuery.data]
  )
}
