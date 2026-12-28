import {
  atomsToDecimal,
  type CurrencyRegistry,
} from '@gateway/console-ui/lib/money'
import {
  type AnalyticsTimeseriesResponse,
  type DashboardOverview,
} from '@/api/dashboard'

export function isoDateDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
}

export function computeMarginPercent(
  revenueAtoms: string,
  marginAtoms: string
): string | null {
  const rev = BigInt(revenueAtoms)
  const margin = BigInt(marginAtoms)
  if (rev <= 0n) return null
  const bps = Number((margin * 10_000n) / rev)
  return `${(bps / 100).toFixed(1)}%`
}

export function computeRatioPercent(
  partAtoms: string,
  totalAtoms: string
): string | null {
  const total = BigInt(totalAtoms)
  if (total <= 0n) return null
  const bps = Number((BigInt(partAtoms) * 10_000n) / total)
  return `${(bps / 100).toFixed(1)}%`
}

export type OverviewSparklines = {
  revenue: number[]
  cost: number[]
  margin: number[]
  requests: number[]
}

export function buildOverviewSparklines(
  timeseriesData: AnalyticsTimeseriesResponse | undefined,
  overviewData: DashboardOverview | undefined,
  registry: CurrencyRegistry
): OverviewSparklines {
  const points = timeseriesData?.timeseries ?? []
  const currency =
    timeseriesData?.reporting_base_currency ??
    overviewData?.reporting_summary?.currency ??
    overviewData?.reporting_base_currency ??
    'USD'
  return {
    revenue: points.map((p) =>
      Number(
        atomsToDecimal(p.net_revenue_reporting_atoms, currency, { registry })
      )
    ),
    cost: points.map((p) =>
      Number(
        atomsToDecimal(p.supplier_cost_reporting_atoms, currency, { registry })
      )
    ),
    margin: points.map((p) =>
      Number(
        atomsToDecimal(p.gross_margin_reporting_atoms, currency, { registry })
      )
    ),
    requests: points.map((p) => Number(p.request_count)),
  }
}

export type DerivedOverviewMetrics = {
  totalRequests: bigint
  totalErrors: bigint
  gatewayRejected: bigint
  reportingCurrency: string
  reportingNetRevenue: string
  reportingSupplierCost: string
  reportingGrossMargin: string
  reportingSubsidy: string
  unconverted: string[]
  marginPct: string | null
  costRatioPct: string | null
  availabilityPct: string | null
  errorPct: string
}

export function deriveOverviewMetrics(
  data: DashboardOverview,
  timeseriesData: AnalyticsTimeseriesResponse | undefined
): DerivedOverviewMetrics {
  const currencyEntries = Object.entries(data.revenue_by_currency)
  let rollupRequests = 0n
  let rollupErrors = 0n
  for (const [, summary] of currencyEntries) {
    rollupRequests += BigInt(summary.request_count)
    rollupErrors += BigInt(summary.error_count)
  }
  const totalRequests = data.request_summary
    ? BigInt(data.request_summary.settled_requests)
    : rollupRequests
  const totalErrors = data.request_summary
    ? BigInt(data.request_summary.charge_errors)
    : rollupErrors
  const gatewayRejected = BigInt(
    data.request_summary?.gateway_rejected ??
      data.gateway_rejected_count ??
      timeseriesData?.totals?.gateway_rejected_count ??
      '0'
  )

  const reportingCurrency =
    data.reporting_summary?.currency ?? data.reporting_base_currency ?? 'USD'
  const reportingNetRevenue =
    data.reporting_summary?.net_customer_revenue_atoms ??
    data.usd_summary.net_customer_revenue_usd_atoms
  const reportingSupplierCost =
    data.reporting_summary?.supplier_cost_atoms ??
    data.usd_summary.supplier_cost_usd_atoms
  const reportingGrossMargin =
    data.reporting_summary?.gross_margin_atoms ??
    data.usd_summary.gross_margin_usd_atoms
  const reportingSubsidy =
    data.reporting_summary?.subsidy_atoms ??
    data.usd_summary.subsidy_usd_atoms ??
    '0'
  const unconverted = data.reporting_summary?.unconverted_currencies ?? []

  const marginPct = computeMarginPercent(
    reportingNetRevenue,
    reportingGrossMargin
  )
  const costRatioPct = computeRatioPercent(
    reportingSupplierCost,
    reportingNetRevenue
  )
  const availabilityPct =
    totalRequests > 0n
      ? (
          ((Number(totalRequests) - Number(totalErrors)) /
            Number(totalRequests)) *
          100
        ).toFixed(2)
      : null
  const errorPct =
    totalRequests > 0n
      ? ((Number(totalErrors) / Number(totalRequests)) * 100).toFixed(2)
      : '0.00'

  return {
    totalRequests,
    totalErrors,
    gatewayRejected,
    reportingCurrency,
    reportingNetRevenue,
    reportingSupplierCost,
    reportingGrossMargin,
    reportingSubsidy,
    unconverted,
    marginPct,
    costRatioPct,
    availabilityPct,
    errorPct,
  }
}
