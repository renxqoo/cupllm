import {
  decimalToAtoms,
  type CurrencyRegistry,
} from '@gateway/console-ui/lib/money'
import {
  MAX_OVERDRAFT_USD_ATOMS,
  NEW_DEBT_LIMIT_USD_ATOMS,
  type SettlementCurrency,
} from '@gateway/kernel'
import { type ReportingSummary } from '@/api/dashboard'
import { type PlatformSettingsMap } from '@/api/ops'
import { readAtomsSetting } from './settings-shared'

export const OVERDRAFT_CURRENCIES = [
  'USD',
  'CNY',
  'POINTS',
] as const satisfies readonly SettlementCurrency[]

export type OverdraftForm = {
  limits: Record<(typeof OVERDRAFT_CURRENCIES)[number], string>
  dailyNewDebt: string
}

export function readOverdraftForm(
  settings: PlatformSettingsMap,
  registry: CurrencyRegistry
): OverdraftForm {
  const saved = settings.overdraft_limit_by_currency
  const limit = (currency: (typeof OVERDRAFT_CURRENCIES)[number]) =>
    readAtomsSetting(saved?.[currency], currency, registry)
  return {
    limits: { USD: limit('USD'), CNY: limit('CNY'), POINTS: limit('POINTS') },
    dailyNewDebt: readAtomsSetting(
      settings.overdraft_daily_new_debt_limit_usd_atoms ??
        String(NEW_DEBT_LIMIT_USD_ATOMS.fallback),
      'USD',
      registry
    ),
  }
}

export function parseOverdraftForm(
  form: OverdraftForm,
  settings: PlatformSettingsMap,
  registry: CurrencyRegistry
) {
  const atoms = (
    value: string,
    currency: SettlementCurrency,
    label: string
  ) => {
    try {
      return decimalToAtoms(value.trim(), currency, {
        allowZero: true,
        registry,
      })
    } catch {
      throw new Error(`${label}格式无效`)
    }
  }
  const limits = Object.fromEntries(
    OVERDRAFT_CURRENCIES.map((currency) => [
      currency,
      atoms(form.limits[currency], currency, `透支上限（${currency}）`),
    ])
  )
  if (BigInt(limits.USD!) > MAX_OVERDRAFT_USD_ATOMS)
    throw new Error('透支上限（USD）不能超过 $10')
  const dailyNewDebt = atoms(form.dailyNewDebt, 'USD', '每日新增欠款上限')
  if (BigInt(dailyNewDebt) > NEW_DEBT_LIMIT_USD_ATOMS.max)
    throw new Error('每日新增欠款上限不能超过 $10,000')
  return {
    overdraft_limit_by_currency: {
      ...settings.overdraft_limit_by_currency,
      ...limits,
    },
    overdraft_daily_new_debt_limit_usd_atoms: dailyNewDebt,
  }
}

export function realizedMarkupBps(
  summary: ReportingSummary | undefined
): number | null {
  if (!summary || summary.unconverted_currencies.length > 0) return null
  const cost = BigInt(summary.supplier_cost_atoms)
  if (cost <= 0n) return null
  const margin = BigInt(summary.net_customer_revenue_atoms) - cost
  return Number((margin * 10_000n) / cost)
}
