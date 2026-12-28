import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { opsApi, quickstartApi } from '@/api'
import { Amount } from '@gateway/console-ui/display/amount'
import { StatCard } from '@gateway/console-ui/display/stat-card'
import { formatCurrencyAtoms } from '@gateway/console-ui/lib/money'
import { cn } from '@gateway/console-ui/lib/utils'
import { QueryContent } from '@gateway/console-ui/page/query-content'
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from '@gateway/console-ui/ui/alert'
import { Button } from '@gateway/console-ui/ui/button'
import { Input } from '@gateway/console-ui/ui/input'
import { AlertTriangle, Calendar, Rocket } from 'lucide-react'
import { useCurrencies } from '@/hooks/use-currencies'
import { PageLayout } from '@/components/page/page-layout'
import { OverviewActionItems } from './overview-action-items'
import { OverviewAnalyticsPanel } from './overview-analytics-panel'
import { OverviewComboChart } from './overview-combo-chart'
import { OverviewCurrencyDonut } from './overview-currency-donut'
import {
  buildOverviewSparklines,
  deriveOverviewMetrics,
  isoDateDaysAgo,
} from './overview-metrics'
import { OverviewSkeleton } from './overview-skeleton'

export function OverviewPage() {
  const { registry } = useCurrencies()
  const [activeDays, setActiveDays] = useState<number | null>(30)
  const [from, setFrom] = useState(() => isoDateDaysAgo(30))
  const [to, setTo] = useState(() => isoDateDaysAgo(0))
  const [validRange, setValidRange] = useState(() => ({
    from: isoDateDaysAgo(30),
    to: isoDateDaysAgo(0),
  }))

  const isDateRangeInvalid = Boolean(from && to && from > to)

  const overviewQuery = useQuery({
    queryKey: ['admin-overview', validRange.from, validRange.to],
    queryFn: () =>
      opsApi.getOverview({ from: validRange.from, to: validRange.to }),
  })

  const timeseriesQuery = useQuery({
    queryKey: [
      'admin-analytics-timeseries',
      validRange.from,
      validRange.to,
      'day',
    ],
    queryFn: () =>
      opsApi.getAnalyticsTimeseries({
        from: validRange.from,
        to: validRange.to,
        group_by: 'day',
      }),
    retry: false,
  })

  const statusQuery = useQuery({
    queryKey: ['quickstart-status'],
    queryFn: () => quickstartApi.getStatus(),
    retry: false,
  })

  function updateDateRange(nextFrom: string, nextTo: string) {
    setActiveDays(null)
    setFrom(nextFrom)
    setTo(nextTo)
    if (nextFrom && nextTo && nextFrom <= nextTo) {
      setValidRange({ from: nextFrom, to: nextTo })
    }
  }

  function applyWindow(days: number) {
    const nextFrom = isoDateDaysAgo(days)
    const nextTo = isoDateDaysAgo(0)
    setActiveDays(days)
    setFrom(nextFrom)
    setTo(nextTo)
    setValidRange({ from: nextFrom, to: nextTo })
  }

  const sparklines = useMemo(
    () =>
      buildOverviewSparklines(
        timeseriesQuery.data,
        overviewQuery.data,
        registry
      ),
    [timeseriesQuery.data, overviewQuery.data, registry]
  )

  return (
    <PageLayout
      title='经营概览与数据分析'
      description='统一基准币种折算营收、毛利趋势、多币种构成与平台供给健康实时洞察。'
      actions={
        <div className='flex w-full max-w-full min-w-0 flex-wrap items-center gap-2.5 sm:w-auto'>
          <div
            className={cn(
              'flex min-h-9 w-full max-w-full flex-wrap items-center gap-1.5 rounded-lg border bg-[var(--bg-surface)] px-2.5 py-1 sm:w-auto sm:flex-nowrap sm:py-0',
              isDateRangeInvalid
                ? 'border-[var(--status-danger-border)]'
                : 'border-[var(--border-subtle)]'
            )}
          >
            <Calendar className='size-3.5 shrink-0 text-[var(--text-muted)]' />
            <Input
              id='ov-from'
              aria-label='开始日期'
              aria-invalid={isDateRangeInvalid}
              type='date'
              max={to || undefined}
              value={from}
              onChange={(event) => updateDateRange(event.target.value, to)}
              className='font-mono-tabular h-7 min-w-0 flex-1 border-0 bg-transparent px-1 text-[12px] shadow-none focus-visible:ring-0 sm:w-[124px] sm:flex-none'
            />
            <span className='shrink-0 text-[12px] text-[var(--text-muted)]'>
              至
            </span>
            <Input
              id='ov-to'
              aria-label='结束日期'
              aria-invalid={isDateRangeInvalid}
              type='date'
              min={from || undefined}
              value={to}
              onChange={(event) => updateDateRange(from, event.target.value)}
              className='font-mono-tabular h-7 min-w-0 flex-1 border-0 bg-transparent px-1 text-[12px] shadow-none focus-visible:ring-0 sm:w-[124px] sm:flex-none'
            />
          </div>

          <div
            role='group'
            aria-label='时间窗口快捷切换'
            className='flex h-9 max-w-full items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-1'
          >
            {[7, 30, 90].map((days) => (
              <button
                key={days}
                type='button'
                onClick={() => applyWindow(days)}
                className={cn(
                  'h-full rounded-md px-2.5 text-[12.5px] whitespace-nowrap transition-colors',
                  activeDays === days
                    ? 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] font-semibold text-[var(--brand-text)] shadow-xs'
                    : 'font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                )}
              >
                近 {days} 天
              </button>
            ))}
          </div>
        </div>
      }
    >
      {isDateRangeInvalid && (
        <Alert variant='destructive'>
          <AlertTriangle className='size-4' />
          <AlertTitle>日期区间无效</AlertTitle>
          <AlertDescription className='flex flex-wrap items-center justify-between gap-2'>
            <span>
              开始日期（{from}）不能晚于结束日期（{to}
              ），当前仍展示最近有效区间（{validRange.from} 至 {validRange.to}
              ）的数据。
            </span>
            <div className='flex flex-wrap items-center gap-2'>
              <Button
                type='button'
                size='sm'
                variant='outline'
                onClick={() => updateDateRange(to, from)}
              >
                互换起止日期
              </Button>
              <Button
                type='button'
                size='sm'
                variant='outline'
                onClick={() => applyWindow(30)}
              >
                恢复近 30 天
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {statusQuery.data && !statusQuery.data.initialized && (
        <Alert variant='info'>
          <Rocket className='size-4' />
          <AlertTitle>尚需完成初始渠道与模型配置</AlertTitle>
          <AlertDescription className='flex flex-wrap items-center justify-between gap-2'>
            <span>
              当前尚未同时配置启用中的渠道和模型，请使用 60 秒向导快速开通。
            </span>
            <Button size='sm' asChild>
              <Link to='/quickstart'>启动 60 秒快速向导</Link>
            </Button>
          </AlertDescription>
        </Alert>
      )}

      <QueryContent query={overviewQuery} fallback={<OverviewSkeleton />}>
        {(data) => {
          const metrics = deriveOverviewMetrics(data, timeseriesQuery.data)
          return (
            <div className='space-y-6'>
              <OverviewActionItems
                unconvertedCurrencies={metrics.unconverted}
              />

              <section className='grid gap-5 sm:grid-cols-2 xl:grid-cols-4'>
                <StatCard
                  label={`折算净营收 (${metrics.reportingCurrency})`}
                  value={
                    <Amount
                      atoms={metrics.reportingNetRevenue}
                      currency={metrics.reportingCurrency}
                      registry={registry}
                      className='font-kpi-tabular'
                    />
                  }
                  badge={metrics.reportingCurrency}
                  badgeTone='brand'
                  hint={`积分锚定 ${data.usd_summary.points_per_usd} pts/$1`}
                  sparkline={sparklines.revenue}
                  sparklineTone='brand'
                />

                <StatCard
                  label={`上游供应商成本 (${metrics.reportingCurrency})`}
                  value={
                    <Amount
                      atoms={metrics.reportingSupplierCost}
                      currency={metrics.reportingCurrency}
                      registry={registry}
                      className='font-kpi-tabular'
                    />
                  }
                  badge={
                    metrics.costRatioPct
                      ? `占比 ${metrics.costRatioPct}`
                      : undefined
                  }
                  badgeTone='neutral'
                  hint={
                    metrics.reportingCurrency !== 'USD'
                      ? `原生 USD：${formatCurrencyAtoms(data.usd_summary.supplier_cost_usd_atoms, 'USD', { registry })}`
                      : `统计区间 ${data.from} 至 ${data.to}`
                  }
                  sparkline={sparklines.cost}
                  sparklineTone='neutral'
                />

                <StatCard
                  label={`综合毛利 (${metrics.reportingCurrency})`}
                  value={
                    <Amount
                      atoms={metrics.reportingGrossMargin}
                      currency={metrics.reportingCurrency}
                      registry={registry}
                      showSign
                      className='font-kpi-tabular'
                    />
                  }
                  badge={
                    metrics.marginPct
                      ? `毛利率 ${metrics.marginPct}`
                      : undefined
                  }
                  badgeTone={
                    BigInt(metrics.reportingGrossMargin) < 0n
                      ? 'danger'
                      : 'success'
                  }
                  hint={
                    BigInt(metrics.reportingSubsidy) > 0n
                      ? `含平台补贴 ${formatCurrencyAtoms(metrics.reportingSubsidy, metrics.reportingCurrency, { registry })}`
                      : '折算净营收 − 上游成本'
                  }
                  sparkline={sparklines.margin}
                  sparklineTone='success'
                />

                <StatCard
                  label='上游推理可用性'
                  value={metrics.totalRequests.toLocaleString()}
                  badge={
                    metrics.availabilityPct
                      ? `${metrics.availabilityPct}%`
                      : '待采样'
                  }
                  badgeTone={
                    metrics.availabilityPct &&
                    Number(metrics.availabilityPct) < 98
                      ? 'warning'
                      : 'success'
                  }
                  hint={
                    <div className='flex flex-wrap items-center gap-x-1.5 gap-y-1'>
                      <span>
                        结算错误{' '}
                        <span className='font-mono-tabular font-medium text-[var(--text-secondary)]'>
                          {metrics.totalErrors.toLocaleString()} (
                          {metrics.errorPct}%)
                        </span>
                      </span>
                      {metrics.gatewayRejected > 0n && (
                        <>
                          <span aria-hidden='true'>·</span>
                          <Link
                            to='/request-logs'
                            className='font-mono-tabular inline-flex items-center rounded-full border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-1.5 py-0.25 text-[11px] font-semibold whitespace-nowrap text-[var(--status-warning)] hover:opacity-85'
                          >
                            网关拦截 {metrics.gatewayRejected.toLocaleString()}
                          </Link>
                        </>
                      )}
                    </div>
                  }
                  sparkline={sparklines.requests}
                  sparklineTone='info'
                />
              </section>

              <section className='grid grid-cols-12 items-stretch gap-5'>
                <div className='col-span-12 xl:col-span-8'>
                  <OverviewComboChart
                    timeseries={timeseriesQuery.data?.timeseries ?? []}
                    reportingCurrency={metrics.reportingCurrency}
                    registry={registry}
                  />
                </div>
                <div className='col-span-12 xl:col-span-4'>
                  <OverviewCurrencyDonut
                    revenueByCurrency={data.revenue_by_currency}
                    reportingCurrency={metrics.reportingCurrency}
                    reportingTotalAtoms={metrics.reportingNetRevenue}
                    registry={registry}
                  />
                </div>
              </section>

              <OverviewAnalyticsPanel
                from={validRange.from}
                to={validRange.to}
                overview={data}
              />
            </div>
          )
        }}
      </QueryContent>
    </PageLayout>
  )
}
