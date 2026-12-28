import {
  extendStatusEntries,
  SHARED_DOMAIN_STATUSES,
} from '@gateway/console-ui/lib/domain-statuses'
import {
  createStatusLookup,
  type StatusMeta,
  type Tone,
} from '@gateway/console-ui/lib/status'

export type { StatusMeta, Tone }

const statuses = {
  enabled: {
    true: { label: '启用', tone: 'success' },
    false: { label: '已吊销', tone: 'danger' },
  },
  keyStatus: {
    ACTIVE: { label: '启用', tone: 'success' },
    DISABLED: { label: '已禁用', tone: 'warning' },
    REVOKED: { label: '已吊销', tone: 'danger' },
  },
  orgKind: extendStatusEntries(SHARED_DOMAIN_STATUSES.orgKind, {
    PERSONAL: { label: '个人账户' },
    TEAM: { label: '组织账户' },
  }),
  enterpriseApplicationStatus:
    SHARED_DOMAIN_STATUSES.enterpriseApplicationStatus,
  orgRole: {
    OWNER: { label: '所有者', tone: 'info' },
    ADMIN: { label: '管理员', tone: 'warning' },
    MEMBER: { label: '成员', tone: 'neutral' },
  },
  memberSuspended: {
    false: { label: '正常', tone: 'success' },
    true: { label: '已暂停', tone: 'danger' },
  },
  spendWindow: {
    DAILY: { label: '按天', tone: 'neutral' },
    MONTHLY: { label: '按月', tone: 'neutral' },
    LIFETIME: { label: '总计', tone: 'neutral' },
  },
  chargeStatus: extendStatusEntries(SHARED_DOMAIN_STATUSES.usageChargeStatus, {
    ERROR: { label: '调用失败' },
  }),
  grantSource: {
    SIGNUP_BONUS: { label: '注册赠金', tone: 'info' },
    TOPUP_BONUS: { label: '充值满赠', tone: 'success' },
    REDEEM_CODE: { label: '兑换码', tone: 'success' },
    REFERRAL_REWARD: { label: '邀请返利', tone: 'info' },
    ADMIN_GRANT: { label: '平台赠送', tone: 'info' },
  },
  transactionKind: {
    TOPUP: { label: '充值入账', tone: 'success' },
    USAGE_BATCH: { label: '推理扣费', tone: 'neutral' },
    CHARGE_REFUND: { label: '计费退款', tone: 'info' },
    REFUND: { label: '支付退款', tone: 'warning' },
    CHARGEBACK: { label: '争议拒付', tone: 'danger' },
    GRANT_CREDIT: { label: '赠金入账', tone: 'success' },
    GRANT_EXPIRE: { label: '赠金过期', tone: 'neutral' },
    SUBSCRIPTION_GRANT: { label: '订阅额度发放', tone: 'info' },
    SUBSCRIPTION_RESET: { label: '订阅额度重置', tone: 'info' },
    SUBSCRIPTION_EXPIRE: { label: '订阅到期', tone: 'neutral' },
    REDEEM: { label: '兑换码领取', tone: 'success' },
    REFERRAL_REWARD: { label: '邀请返利', tone: 'success' },
    REFERRAL_CLAWBACK: { label: '返利追回', tone: 'danger' },
    ADMIN_ADJUST: { label: '平台调账', tone: 'warning' },
  },
  orderKind: extendStatusEntries(SHARED_DOMAIN_STATUSES.paymentOrderKind, {
    SUBSCRIPTION: { tone: 'info' },
  }),
  orderStatus: extendStatusEntries(SHARED_DOMAIN_STATUSES.paymentOrder, {
    PARTIALLY_REFUNDED: { tone: 'warning' },
    REFUNDED: { label: '已退款' },
    CHARGEBACK: { label: '已拒付' },
  }),
  paymentProvider: {
    stripe: { label: 'Stripe', tone: 'info' },
    alipay: { label: '支付宝', tone: 'info' },
    wechat: { label: '微信支付', tone: 'success' },
    epay: { label: '易支付 (EPay)', tone: 'neutral' },
  },
  subscriptionStatus: {
    ACTIVE: { label: '生效中', tone: 'success' },
    PAST_DUE: { label: '待续费', tone: 'warning' },
    CANCELLED: { label: '已取消', tone: 'neutral' },
    EXPIRED: { label: '已过期', tone: 'danger' },
  },
  billingCycle: extendStatusEntries(SHARED_DOMAIN_STATUSES.planCycle, {
    MONTHLY: { label: '按月付费', tone: 'neutral' },
    YEARLY: { label: '按年付费', tone: 'info' },
  }),
  resetInterval: extendStatusEntries(SHARED_DOMAIN_STATUSES.resetInterval, {
    DAILY: { tone: 'info' },
    MONTHLY: { tone: 'neutral' },
  }),
  invoiceStatus: {
    ISSUED: { label: '已开具', tone: 'success' },
    VOID: { label: '已作废', tone: 'neutral' },
  },
  referralTrigger: extendStatusEntries(SHARED_DOMAIN_STATUSES.referralTrigger, {
    FIRST_TOPUP: { label: '首充奖励' },
    TOPUP: { label: '充值返利' },
    USAGE: { label: '消费返利', tone: 'info' },
  }),
  invitationStatus: {
    PENDING: { label: '待接受', tone: 'warning' },
    ACCEPTED: { label: '已接受', tone: 'success' },
    EXPIRED: { label: '已过期', tone: 'danger' },
  },
  oauthProvider: {
    github: { label: 'GitHub', tone: 'neutral' },
    google: { label: 'Google', tone: 'info' },
  },
  asyncTaskStatus: extendStatusEntries(SHARED_DOMAIN_STATUSES.asyncTaskStatus, {
    FAILED: { label: '失败' },
    CANCELLED: { tone: 'neutral' },
  }),
  asyncTaskFailureCategory: {
    UPSTREAM_SYSTEM: { label: '上游故障', tone: 'danger' },
    TIMEOUT: { label: '执行超时', tone: 'warning' },
    USER_CANCELLED: { label: '用户取消', tone: 'neutral' },
    CONTENT_POLICY: { label: '内容合规拦截', tone: 'warning' },
    INVALID_INPUT: { label: '参数无效', tone: 'warning' },
    UPSTREAM_BILLED: { label: '上游已计费', tone: 'danger' },
    UNKNOWN: { label: '未知原因', tone: 'neutral' },
  },
  asyncTaskRefundEligibility: extendStatusEntries(
    SHARED_DOMAIN_STATUSES.refundEligibility,
    {
      DENIED_USER_CANCELLED: { label: '不可退（用户取消）' },
      DENIED_POLICY_OR_CLIENT: {
        label: '不可退（合规/参数）',
        tone: 'warning',
      },
      DENIED_UPSTREAM_BILLED: {
        label: '不可退（上游已计费）',
        tone: 'danger',
      },
      DENIED_ABUSE_LIMIT: { label: '不可退（触发风控）' },
      MANUAL_REVIEW: { label: '人工复核中' },
      NOT_APPLICABLE: { label: '无需退款' },
    }
  ),
  alertRuleKind: {
    LOW_BALANCE: { label: '低余额告警', tone: 'warning' },
    DAILY_SPEND: { label: '日消费告警', tone: 'info' },
    ERROR_RATE: { label: '错误率告警', tone: 'danger' },
  },
  alertRuleEnabled: {
    true: { label: '已启用', tone: 'success' },
    false: { label: '已停用', tone: 'neutral' },
  },
  alertDeliveryChannel: {
    WEBHOOK: { label: 'Webhook', tone: 'info' },
    EMAIL: { label: '邮件', tone: 'neutral' },
  },
  alertDeliveryStatus: {
    PENDING: { label: '待投递', tone: 'warning' },
    DELIVERED: { label: '已送达', tone: 'success' },
    FAILED: { label: '投递失败', tone: 'danger' },
  },
  allocationStatus: {
    ACTIVE: { label: '生效中', tone: 'success' },
    EXPIRED: { label: '已到期', tone: 'warning' },
    REVOKED: { label: '已吊销', tone: 'danger' },
  },
  providerSort: {
    default: { label: '默认排序', tone: 'neutral' },
    price: { label: '最低价格优先', tone: 'success' },
    latency: { label: '最低延迟优先', tone: 'info' },
    throughput: { label: '最高吞吐优先', tone: 'info' },
  },
  dataCollection: {
    deny: { label: '不留存/不训练', tone: 'success' },
    allow: { label: '遵循上游默认策略', tone: 'neutral' },
  },
} satisfies Record<string, Record<string, StatusMeta>>

export const orgRoleValues = ['OWNER', 'ADMIN', 'MEMBER'] as const

export type StatusDomain = keyof typeof statuses

const lookup = createStatusLookup(statuses)

export const statusMeta = lookup.statusMeta
export const statusLabel = lookup.statusLabel
