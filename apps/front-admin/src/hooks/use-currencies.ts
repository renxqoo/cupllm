import { useEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { currenciesApi, opsApi } from '@/api'
import { createUseCurrenciesHook } from '@gateway/console-ui/hooks/use-currencies'
import {
  DEFAULT_CURRENCIES,
  setPlatformDefaultCurrency,
  usePlatformDefaultCurrency as useSharedPlatformDefaultCurrency,
} from '@gateway/console-ui/lib/currency-registry'
import { resolveSettlementCurrency } from '@gateway/console-ui/lib/money'
import { type SettlementCurrency } from '@gateway/kernel'
import { type CurrencyView } from '@/api/currencies'

const FALLBACK_VIEWS: CurrencyView[] = DEFAULT_CURRENCIES.map((item) => ({
  ...item,
  created_at: '',
}))

const useAdminCurrenciesBase = createUseCurrenciesHook<CurrencyView>({
  queryKey: ['admin-currencies'],
  queryFn: () => currenciesApi.listCurrencies(),
  fallbackItems: FALLBACK_VIEWS,
  staleTime: 60_000,
  retry: false,
})

export function useCurrencies(options?: { enabled?: boolean }) {
  const { query, currencies, registry, decimalsMap, fiatCurrencies } =
    useAdminCurrenciesBase(options)

  const settlementCurrencies = useMemo(
    () => currencies.filter((item) => item.settlement_enabled),
    [currencies]
  )

  const fiatPaymentCurrencies = useMemo(() => {
    const enabledFiat = currencies.filter(
      (item) => item.kind === 'FIAT' && item.fiat_payment_enabled
    )
    return enabledFiat.length > 0 ? enabledFiat : fiatCurrencies
  }, [currencies, fiatCurrencies])

  return {
    query,
    currencies,
    settlementCurrencies,
    fiatCurrencies,
    fiatPaymentCurrencies,
    registry,
    decimalsMap,
    getCurrency: (code: string) => registry[code.trim().toUpperCase()],
  }
}

export function usePlatformDefaultCurrency(
  fallback: SettlementCurrency = 'USD'
): SettlementCurrency {
  const settingsQuery = useQuery({
    queryKey: ['admin-settings'],
    queryFn: () => opsApi.getSettings(),
    staleTime: 60_000,
    retry: false,
  })
  const raw = settingsQuery.data?.settings?.default_settlement_currency
  useEffect(() => {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      setPlatformDefaultCurrency(raw)
    }
  }, [raw])
  const synced = useSharedPlatformDefaultCurrency(fallback)
  return typeof raw === 'string' && raw.trim().length > 0
    ? resolveSettlementCurrency(raw)
    : synced
}
