import { type Dispatch, type SetStateAction } from 'react'
import { type QueryClient } from '@tanstack/react-query'
import { billingApi, observabilityApi } from '@/api'
import { type PlaygroundUsage } from '@gateway/ai/playground'
import {
  totalCacheWrites,
  type CacheWrites,
} from '@gateway/console-ui/lib/cache-usage'
import {
  formatCurrencyAtoms,
  type CurrencyCatalog,
} from '@gateway/console-ui/lib/money'
import { type SettlementCurrency } from '@gateway/kernel'
import { type MessageTurn, type RunResult } from './playground-types'

export type SettledChargeSummary = CacheWrites & {
  request_id: string
  input_tokens: string
  output_tokens: string
  cache_read_tokens?: string
  reasoning_tokens?: string
  customer_currency: SettlementCurrency
  customer_cost_atoms: string
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      window.clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function fetchSettledChargeByRequestId(
  orgId: string,
  requestId: string,
  signal: AbortSignal
): Promise<SettledChargeSummary | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal.aborted) return null
    try {
      const detail = await observabilityApi.getRequestLog(orgId, requestId)
      if (detail.charge) return detail.charge
    } catch {
      void 0
    }
    if (signal.aborted) return null
    try {
      const response = await billingApi.listUsageCharges(orgId, { limit: 20 })
      const matched = response.items.find(
        (item) => item.request_id === requestId
      )
      if (matched) return matched
    } catch {
      return null
    }
    if (attempt === 0) {
      try {
        await abortableDelay(600, signal)
      } catch {
        return null
      }
    }
  }
  return null
}

function usageFromSettledCharge(charge: SettledChargeSummary): PlaygroundUsage {
  const inputTokens = Number(charge.input_tokens)
  const outputTokens = Number(charge.output_tokens)
  const cacheReadTokens = charge.cache_read_tokens
    ? Number(charge.cache_read_tokens)
    : 0
  const reasoningTokens = charge.reasoning_tokens
    ? Number(charge.reasoning_tokens)
    : 0
  const cacheWriteTokens = Number(totalCacheWrites(charge))
  const cacheWrite12hTokens = Number(charge.cache_write_12h_tokens)
  return {
    inputTokens,
    ...(cacheWriteTokens > 0
      ? {
          cacheWriteTokens,
          ...(cacheWrite12hTokens > 0
            ? { cacheWrite12hTokens }
            : {
                cacheWrite5mTokens: Number(charge.cache_write_5m_tokens),
                cacheWrite1hTokens: Number(charge.cache_write_1h_tokens),
              }),
        }
      : {}),
    outputTokens,
    totalTokens:
      inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

export function scheduleSettledChargeHydration({
  orgId,
  requestId,
  catalog,
  controllers,
  setPane,
  setHistory,
  syncHistory,
}: {
  orgId: string
  requestId: string
  catalog: CurrencyCatalog
  controllers: Set<AbortController>
  setPane: Dispatch<SetStateAction<RunResult>>
  setHistory: Dispatch<SetStateAction<MessageTurn[]>>
  syncHistory: boolean
}) {
  const controller = new AbortController()
  controllers.add(controller)
  void fetchSettledChargeByRequestId(orgId, requestId, controller.signal)
    .then((matched) => {
      if (!matched || controller.signal.aborted) return
      const settledCost = formatCurrencyAtoms(
        matched.customer_cost_atoms,
        matched.customer_currency,
        { registry: catalog }
      )
      const chargeUsage = usageFromSettledCharge(matched)
      setPane((prev) =>
        prev.requestId === requestId
          ? {
              ...prev,
              cost: settledCost,
              costEstimated: false,
              usage: chargeUsage,
            }
          : prev
      )
      if (syncHistory) {
        setHistory((prev) =>
          prev.map((turn) =>
            turn.role === 'assistant' && turn.requestId === requestId
              ? {
                  ...turn,
                  cost: settledCost,
                  costEstimated: false,
                  usage: chargeUsage,
                }
              : turn
          )
        )
      }
    })
    .finally(() => {
      controllers.delete(controller)
    })
}

const PLAYGROUND_INVALIDATION_KEYS = [
  'client-wallet',
  'client-usage-summary',
  'usage-summary',
  'usage-charges',
  'client-request-logs',
] as const

export function invalidatePlaygroundQueries(queryClient: QueryClient) {
  for (const key of PLAYGROUND_INVALIDATION_KEYS) {
    void queryClient.invalidateQueries({ queryKey: [key] })
  }
}
