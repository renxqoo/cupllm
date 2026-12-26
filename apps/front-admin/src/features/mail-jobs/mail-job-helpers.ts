import { type AdminMailJobRecord, type MailJobTemplate } from '@/api/ops'

export type MailJobCategoryFilter = 'ALL' | MailJobTemplate
export type MailJobStatusFilter = 'ALL' | AdminMailJobRecord['status']

export const MAIL_JOB_CATEGORY_LABELS: Record<MailJobTemplate, string> = {
  ACCOUNT_ACTIVATION: '账号激活',
  PASSWORD_RESET: '密码重置',
  ORG_INVITE: '团队邀请',
  EMAIL_VERIFY: '邮箱验证',
  ALERT: '余额 / 消费告警',
}

export const MAIL_JOB_CATEGORY_SUBTITLES: Record<MailJobTemplate, string> = {
  ACCOUNT_ACTIVATION: '客户首次激活邮件',
  PASSWORD_RESET: '安全密码重置邮件',
  ORG_INVITE: '组织成员邀请邮件',
  EMAIL_VERIFY: '邮箱地址验证邮件',
  ALERT: '余额与用量告警邮件',
}

export const MAIL_JOB_STATUS_LABELS: Record<
  AdminMailJobRecord['status'] | 'SENDING',
  string
> = {
  PENDING: '排队中',
  SENDING: '发送中',
  SENT: '已发送',
  FAILED: '发送失败',
}

export const MAIL_JOB_CATEGORY_ORDER: readonly MailJobTemplate[] = [
  'ACCOUNT_ACTIVATION',
  'PASSWORD_RESET',
  'ORG_INVITE',
  'EMAIL_VERIFY',
  'ALERT',
]

export function filterMailJobs(
  items: readonly AdminMailJobRecord[],
  category: MailJobCategoryFilter,
  keyword: string
): AdminMailJobRecord[] {
  const normalizedKeyword = keyword.trim().toLowerCase()
  return items.filter((job) => {
    if (category !== 'ALL' && job.template !== category) {
      return false
    }
    if (!normalizedKeyword) {
      return true
    }
    return (
      job.recipient_email.toLowerCase().includes(normalizedKeyword) ||
      job.subject.toLowerCase().includes(normalizedKeyword) ||
      (job.last_error?.toLowerCase().includes(normalizedKeyword) ?? false)
    )
  })
}

export function formatMailJobError(error: string | null): string | null {
  if (!error) return null
  if (error === 'smtp_not_configured') {
    return '未配置或未启用 SMTP（smtp_not_configured）'
  }
  return error
}

export function categoryChipClass(category: MailJobTemplate): string {
  switch (category) {
    case 'ACCOUNT_ACTIVATION':
      return 'border-[var(--brand-border)] bg-[var(--brand-soft)] text-[var(--brand-on-soft)]'
    case 'PASSWORD_RESET':
      return 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)]'
    case 'ORG_INVITE':
      return 'border-[var(--status-info-border)] bg-[var(--status-info-bg)] text-[var(--status-info)]'
    case 'EMAIL_VERIFY':
      return 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success)]'
    case 'ALERT':
      return 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger)]'
  }
}
