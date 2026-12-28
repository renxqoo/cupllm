import { useMemo } from 'react'
import { currenciesApi } from '@/api'
import { createUseCurrenciesHook } from '@gateway/console-ui/hooks/use-currencies'
import {
  DEFAULT_CURRENCIES,
  resolveCurrencyMetadata,
  type CurrencyRegistryEntry,
} from '@gateway/console-ui/lib/currency-registry'
import { type CurrencyView } from '@/api/currencies'

const fallbackCurrencies: CurrencyView[] = DEFAULT_CURRENCIES.map((item) => ({
  ...item,
  created_at: '',
}))

const useClientCurrenciesBase = createUseCurrenciesHook<CurrencyView>({
  queryKey: ['client-currencies'],
  queryFn: () => currenciesApi.listClientCurrencies(),
  fallbackItems: fallbackCurrencies,
  staleTime: 60_000,
})

export function useCurrencies() {
  const { query, currencies, registry } = useClientCurrenciesBase()

  const settlementCurrencies = useMemo(() => {
    const enabled = currencies.filter((item) => item.settlement_enabled)
    return enabled.length > 0 ? enabled : fallbackCurrencies
  }, [currencies])

  const fiatPaymentCurrencies = useMemo(() => {
    const enabled = currencies.filter((item) => item.fiat_payment_enabled)
    return enabled.length > 0
      ? enabled
      : fallbackCurrencies.filter((item) => item.fiat_payment_enabled)
  }, [currencies])

  return {
    currencies,
    settlementCurrencies,
    fiatPaymentCurrencies,
    byCode: registry,
    getCurrency: (code: string): CurrencyRegistryEntry =>
      resolveCurrencyMetadata(code, registry),
    loading: query.isPending,
    error: query.error,
    refetch: () => {
      void query.refetch()
    },
  }
}
