import { type CurrencyCode } from '@gateway/kernel'
import {
  resolveCurrencyMetadata,
  type CurrencyCatalog,
  type CurrencyRegistryEntry,
} from './currency-registry'

const LOCALIZED_CURRENCY_NAMES: Readonly<Record<string, string>> = {
  CNY: '人民币',
  USD: '美元',
  POINTS: '积分',
}

const wordSymbolPattern = /^[A-Za-z0-9\s]+$/

export function usesSuffixSymbol(
  meta: Pick<CurrencyRegistryEntry, 'kind' | 'symbol'>
): boolean {
  return meta.kind === 'VIRTUAL' || wordSymbolPattern.test(meta.symbol)
}

export function currencySymbolFor(
  currency: CurrencyCode | string,
  registry?: CurrencyCatalog
): string {
  return resolveCurrencyMetadata(currency, registry).symbol
}

export function currencyDisplayName(meta: CurrencyRegistryEntry): string {
  return Object.hasOwn(LOCALIZED_CURRENCY_NAMES, meta.code)
    ? LOCALIZED_CURRENCY_NAMES[meta.code]!
    : meta.name
}

export function currencyUnitLabel(
  currency: CurrencyCode | string,
  registry?: CurrencyCatalog
): string {
  const meta = resolveCurrencyMetadata(currency, registry)
  return meta.kind === 'VIRTUAL' ? meta.symbol : meta.code
}

export function currencyBadgeLabel(
  currency: CurrencyCode | string,
  registry?: CurrencyCatalog
): string {
  const meta = resolveCurrencyMetadata(currency, registry)
  return meta.symbol === meta.code ? meta.code : `${meta.code} (${meta.symbol})`
}

export function currencyPrecisionBadgeLabel(
  currency: CurrencyCode | string,
  registry?: CurrencyCatalog
): string {
  const decimals = resolveCurrencyMetadata(currency, registry).decimals
  return `${currency} (${decimals}位)`
}

export function currencySelectLabel(meta: CurrencyRegistryEntry): string {
  const displayName = currencyDisplayName(meta)
  if (meta.code === 'POINTS') return `POINTS (${displayName})`
  if (meta.symbol === meta.code) return `${meta.code} (${displayName})`
  return `${meta.code} (${meta.symbol} ${displayName})`
}

export function formatCurrencyOptionLabel(meta: CurrencyRegistryEntry): string {
  return `${meta.code} (${meta.symbol}) · ${meta.name}`
}

export function formatCurrencyShortLabel(meta: CurrencyRegistryEntry): string {
  return `${meta.code} (${meta.symbol})`
}

export function formatWithCurrencySymbol(
  formattedNumber: string,
  currency: CurrencyCode | string,
  options?: {
    prefix?: string
    symbol?: string
    registry?: CurrencyCatalog
    unitSuffix?: string
  }
): string {
  const meta = resolveCurrencyMetadata(currency, options?.registry)
  const symbol = options?.symbol ?? meta.symbol
  const prefix = options?.prefix ?? ''
  const unit = options?.unitSuffix ? ` / ${options.unitSuffix}` : ''
  if (usesSuffixSymbol({ kind: meta.kind, symbol })) {
    return `${prefix}${formattedNumber} ${symbol}${unit}`
  }
  return `${prefix}${symbol}${formattedNumber}${unit}`
}
