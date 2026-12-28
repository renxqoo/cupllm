import { Skeleton } from '@gateway/console-ui/ui/skeleton'

export function OverviewSkeleton() {
  return (
    <div role='status' aria-label='加载经营概览数据' className='space-y-6'>
      <section
        aria-label='核心指标加载骨架'
        className='grid gap-5 sm:grid-cols-2 xl:grid-cols-4'
      >
        {Array.from({ length: 4 }).map((_, index) => (
          <div
            key={index}
            data-slot='overview-kpi-skeleton'
            className='kpi-card flex flex-col justify-between gap-3 p-5'
          >
            <div className='flex items-center justify-between gap-2'>
              <Skeleton className='h-4 w-28 rounded-md bg-[var(--bg-surface-muted)]' />
              <Skeleton className='h-5 w-14 rounded-full bg-[var(--bg-surface-subtle)]' />
            </div>
            <Skeleton className='h-8 w-36 rounded-md bg-[var(--bg-surface-muted)]' />
            <div className='flex items-center justify-between gap-2 pt-1'>
              <Skeleton className='h-3.5 w-32 rounded bg-[var(--bg-surface-subtle)]' />
              <Skeleton className='h-7 w-20 rounded bg-[var(--bg-surface-subtle)]' />
            </div>
          </div>
        ))}
      </section>

      <section
        aria-label='趋势与多币种图表加载骨架'
        className='grid grid-cols-12 items-stretch gap-5'
      >
        <div
          data-slot='overview-chart-skeleton'
          className='token-card col-span-12 space-y-4 p-6 xl:col-span-8'
        >
          <div className='flex items-center justify-between gap-2'>
            <div className='space-y-1.5'>
              <Skeleton className='h-5 w-44 rounded-md bg-[var(--bg-surface-muted)]' />
              <Skeleton className='h-3.5 w-64 rounded bg-[var(--bg-surface-subtle)]' />
            </div>
            <Skeleton className='h-7 w-32 rounded-lg bg-[var(--bg-surface-subtle)]' />
          </div>
          <Skeleton className='h-[280px] w-full rounded-xl bg-[var(--bg-surface-subtle)]' />
        </div>

        <div
          data-slot='overview-chart-skeleton'
          className='token-card col-span-12 flex flex-col justify-between gap-4 p-6 xl:col-span-4'
        >
          <div className='space-y-1.5'>
            <Skeleton className='h-5 w-36 rounded-md bg-[var(--bg-surface-muted)]' />
            <Skeleton className='h-3.5 w-52 rounded bg-[var(--bg-surface-subtle)]' />
          </div>
          <div className='my-2 flex items-center justify-center'>
            <Skeleton className='size-[176px] rounded-full bg-[var(--bg-surface-subtle)]' />
          </div>
          <div className='space-y-2.5 border-t border-[var(--border-subtle)] pt-3'>
            <Skeleton className='h-9 w-full rounded-lg bg-[var(--bg-surface-subtle)]' />
            <Skeleton className='h-9 w-full rounded-lg bg-[var(--bg-surface-subtle)]' />
          </div>
        </div>
      </section>

      <div className='token-card space-y-3 p-6'>
        <Skeleton className='h-5 w-48 rounded-md bg-[var(--bg-surface-muted)]' />
        <Skeleton className='h-10 w-full rounded-lg bg-[var(--bg-surface-subtle)]' />
        <Skeleton className='h-10 w-full rounded-lg bg-[var(--bg-surface-subtle)]' />
      </div>
    </div>
  )
}
