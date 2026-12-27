import {
  atomsToDecimal,
  decimalToAtoms,
  type CurrencyRegistry,
} from '@gateway/console-ui/lib/money'
import { type AdminOrg } from '@/api/orgs'

export type OverdraftMode = 'inherit' | 'forbidden' | 'custom'
export type OrgOverdraftForm = { mode: OverdraftMode; amount: string }

export function readOrgOverdraft(
  org: AdminOrg,
  registry: CurrencyRegistry
): OrgOverdraftForm {
  const atoms = org.overdraft_limit_atoms ?? null
  if (atoms === null) return { mode: 'inherit', amount: '' }
  if (atoms === '0') return { mode: 'forbidden', amount: '' }
  return {
    mode: 'custom',
    amount: atomsToDecimal(atoms, org.settlement_currency, { registry }),
  }
}

export function parseOrgOverdraft(
  { mode, amount }: OrgOverdraftForm,
  org: AdminOrg,
  registry: CurrencyRegistry
): string | null {
  if (mode === 'inherit') return null
  if (mode === 'forbidden') return '0'
  try {
    return decimalToAtoms(amount.trim(), org.settlement_currency, { registry })
  } catch {
    throw new Error('自定义透支上限必须为大于 0 的金额')
  }
}
