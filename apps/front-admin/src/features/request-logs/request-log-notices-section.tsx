import { type RequestNotice } from '@gateway/contracts/console-types'
import { REQUEST_NOTICE_DESCRIPTIONS } from './request-notices'

export function RequestLogNoticesSection({
  notices,
}: {
  notices: readonly RequestNotice[]
}) {
  if (notices.length === 0) return null
  return (
    <section aria-label='网关处理说明' className='space-y-2'>
      <h3 className='text-[13px] font-semibold text-[var(--text-primary)]'>
        网关处理说明
      </h3>
      <ul className='divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--status-warning-border)]'>
        {notices.map(({ code, detail }) => {
          const { title, effect } = REQUEST_NOTICE_DESCRIPTIONS[code]
          return (
            <li key={code} className='space-y-0.5 bg-[var(--bg-surface)] p-3.5'>
              <p className='text-[13px] font-semibold text-[var(--text-primary)]'>
                {title}
              </p>
              <p className='text-[12.5px] text-[var(--text-secondary)]'>
                {effect}
              </p>
              {detail && (
                <p className='font-mono-tabular text-[11.5px] break-words text-[var(--text-muted)]'>
                  {detail}
                </p>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
