import { type StatusMeta } from './status'

export const SHARED_DOMAIN_STATUSES = {
  orgKind: {
    PERSONAL: { label: '个人客户', tone: 'neutral' },
    TEAM: { label: '组织客户', tone: 'info' },
  },
  enterpriseApplicationStatus: {
    PENDING: { label: '待审核', tone: 'warning' },
    APPROVED: { label: '已通过', tone: 'success' },
    REJECTED: { label: '已驳回', tone: 'danger' },
    CANCELLED: { label: '已撤回', tone: 'neutral' },
  },
  paymentOrder: {
    PENDING: { label: '待支付', tone: 'warning' },
    PAID: { label: '已支付', tone: 'success' },
    PARTIALLY_REFUNDED: { label: '部分退款', tone: 'info' },
    REFUNDED: { label: '已全额退款', tone: 'neutral' },
    CHARGEBACK: { label: '拒付争议', tone: 'danger' },
    FAILED: { label: '支付失败', tone: 'danger' },
    EXPIRED: { label: '已过期', tone: 'neutral' },
  },
  paymentOrderKind: {
    TOPUP: { label: '余额充值', tone: 'info' },
    SUBSCRIPTION: { label: '套餐订阅', tone: 'success' },
  },
  planCycle: {
    MONTHLY: { label: '按月', tone: 'info' },
    YEARLY: { label: '按年', tone: 'success' },
  },
  resetInterval: {
    DAILY: { label: '每日重置', tone: 'warning' },
    MONTHLY: { label: '每月重置', tone: 'info' },
  },
  referralTrigger: {
    FIRST_TOPUP: { label: '首次充值', tone: 'success' },
    TOPUP: { label: '充值返佣', tone: 'info' },
    USAGE: { label: '消费返佣', tone: 'neutral' },
  },
  usageChargeStatus: {
    SETTLED: { label: '已结算', tone: 'success' },
    ERROR: { label: '异常', tone: 'danger' },
  },
  asyncTaskStatus: {
    QUEUED: { label: '排队中', tone: 'neutral' },
    PROCESSING: { label: '处理中', tone: 'info' },
    SUCCEEDED: { label: '已完成', tone: 'success' },
    FAILED: { label: '已失败', tone: 'danger' },
    CANCELLED: { label: '已取消', tone: 'warning' },
  },
  refundEligibility: {
    PENDING: { label: '待判定', tone: 'neutral' },
    AUTO_REFUNDED: { label: '已自动退款', tone: 'success' },
    DENIED_USER_CANCELLED: { label: '拒退（用户取消）', tone: 'neutral' },
    DENIED_POLICY_OR_CLIENT: { label: '拒退（策略/驳回）', tone: 'neutral' },
    DENIED_UPSTREAM_BILLED: { label: '拒退（上游已计费）', tone: 'warning' },
    DENIED_ABUSE_LIMIT: { label: '拒退（超限）', tone: 'danger' },
    MANUAL_REVIEW: { label: '待人工复核', tone: 'warning' },
    NOT_APPLICABLE: { label: '不适用', tone: 'neutral' },
  },
} as const satisfies Record<string, Record<string, StatusMeta>>

export function extendStatusEntries<
  T extends Readonly<Record<string, StatusMeta>>,
>(
  base: T,
  overrides: Partial<Record<keyof T, Partial<StatusMeta>>>
): Record<keyof T, StatusMeta> {
  const result = {} as Record<keyof T, StatusMeta>
  for (const key of Object.keys(base) as (keyof T)[]) {
    const patch = overrides[key]
    result[key] = patch ? { ...base[key]!, ...patch } : base[key]!
  }
  return result
}
