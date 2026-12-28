import { useEffect, useMemo } from 'react'
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { type CurrencyDecimalsMap } from '@gateway/kernel'
import {
  setCurrencyRegistry,
  useCurrencyRegistry,
  type CurrencyRegistry,
  type CurrencyRegistryEntry,
} from '../lib/currency-registry'
import { buildDecimalsMap } from '../lib/money'

export type CreateUseCurrenciesHookOptions<T extends CurrencyRegistryEntry> = {
  queryKey: readonly unknown[]
  queryFn: () => Promise<{ items: T[] }>
  fallbackItems: readonly T[]
  staleTime?: number
  retry?: boolean | number
}

export type UseCurrenciesBaseResult<T extends CurrencyRegistryEntry> = {
  query: UseQueryResult<{ items: T[] }>
  currencies: T[]
  registry: CurrencyRegistry
  decimalsMap: CurrencyDecimalsMap
  fiatCurrencies: T[]
}

export function createUseCurrenciesHook<T extends CurrencyRegistryEntry>(
  config: CreateUseCurrenciesHookOptions<T>
) {
  const fallbackCopy = [...config.fallbackItems]

  return function useCurrenciesBase(options?: {
    enabled?: boolean
  }): UseCurrenciesBaseResult<T> {
    const syncedRegistry = useCurrencyRegistry()
    const query = useQuery({
      queryKey: config.queryKey,
      queryFn: async () => {
        const response = await config.queryFn()
        if (response.items.length > 0) {
          setCurrencyRegistry(response.items)
        }
        return response
      },
      staleTime: config.staleTime ?? 60_000,
      ...(config.retry !== undefined ? { retry: config.retry } : {}),
      enabled: options?.enabled ?? true,
    })

    useEffect(() => {
      if (query.data?.items && query.data.items.length > 0) {
        setCurrencyRegistry(query.data.items)
      }
    }, [query.data])

    const currencies = useMemo<T[]>(() => {
      const items = query.data?.items
      return items && items.length > 0 ? items : fallbackCopy
    }, [query.data?.items])

    const registry = useMemo<CurrencyRegistry>(() => {
      const map: Record<string, CurrencyRegistryEntry> = { ...syncedRegistry }
      for (const item of currencies) {
        map[item.code.toUpperCase()] = item
      }
      return map
    }, [currencies, syncedRegistry])

    const decimalsMap = useMemo(() => buildDecimalsMap(registry), [registry])

    const fiatCurrencies = useMemo(
      () => currencies.filter((item) => item.kind === 'FIAT'),
      [currencies]
    )

    return {
      query,
      currencies,
      registry,
      decimalsMap,
      fiatCurrencies,
    }
  }
}
