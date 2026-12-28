import { SHARED_DOMAIN_STATUSES } from '@gateway/console-ui/lib/domain-statuses'
import {
  createStatusLookup,
  type StatusMeta,
  type Tone,
} from '@gateway/console-ui/lib/status'

export type { StatusMeta, Tone }

const statuses = {
  ...SHARED_DOMAIN_STATUSES,
  enabled: {
    true: { label: '启用', tone: 'success' },
    false: { label: '停用', tone: 'neutral' },
  },
  disabled: {
    false: { label: '正常', tone: 'success' },
    true: { label: '已停用', tone: 'danger' },
  },
  userRole: {
    SUPER_ADMIN: { label: '超级管理员', tone: 'info' },
    USER: { label: '普通用户', tone: 'neutral' },
  },
  currency: {
    USD: { label: 'USD', tone: 'info' },
    CNY: { label: 'CNY', tone: 'success' },
    POINTS: { label: 'POINTS', tone: 'warning' },
  },
  currencyKind: {
    FIAT: { label: '法币', tone: 'info' },
    VIRTUAL: { label: '虚拟积分', tone: 'warning' },
  },
  fxStatus: {
    ACTIVE: { label: '生效中', tone: 'success' },
    SCHEDULED: { label: '待生效', tone: 'info' },
    EXPIRED: { label: '已过期', tone: 'neutral' },
    CANCELLED: { label: '已作废', tone: 'danger' },
  },
  pricingSide: {
    CUSTOMER: { label: '客户售价', tone: 'info' },
    SUPPLIER: { label: '供应商成本', tone: 'warning' },
  },
  priceVersionLifecycle: {
    ACTIVE: { label: '生效中', tone: 'success' },
    SCHEDULED: { label: '待生效预约', tone: 'info' },
    SUPERSEDED: { label: '已替代', tone: 'neutral' },
    RETIRED: { label: '已停用', tone: 'warning' },
    CANCELLED: { label: '已撤销', tone: 'danger' },
  },
  modifierLayer: {
    PRODUCT: { label: '产品层', tone: 'info' },
    COMMERCIAL: { label: '商业层', tone: 'success' },
  },
  modifierKind: {
    MULTIPLIER: { label: '倍率调价', tone: 'info' },
    EXACT_RATE_CARD: { label: '切换价卡', tone: 'warning' },
  },
  overrideKind: {
    MULTIPLIER: { label: '折扣倍率', tone: 'info' },
    EXACT_PRICE: { label: '专属价卡', tone: 'warning' },
  },
  keyHealth: {
    HEALTHY: { label: '健康', tone: 'success' },
    COOLDOWN: { label: '冷却中', tone: 'warning' },
    DISABLED: { label: '已停用', tone: 'neutral' },
  },
  pricingSource: {
    MANUAL: { label: '手动配置', tone: 'neutral' },
    SYNC: { label: '社区同步', tone: 'info' },
  },
  pricingSyncStatus: {
    added: { label: '新增', tone: 'success' },
    updated: { label: '变更', tone: 'warning' },
    unchanged: { label: '未变化', tone: 'neutral' },
    skipped: { label: '已跳过', tone: 'danger' },
  },
  paymentRefund: {
    PENDING: { label: '退款处理中', tone: 'warning' },
    SUCCEEDED: { label: '退款成功', tone: 'success' },
    FAILED: { label: '退款失败', tone: 'danger' },
  },
  channelHealthStatus: {
    healthy: { label: '有样本健康', tone: 'success' },
    standby: { label: '无样本待命', tone: 'neutral' },
    degraded: { label: '部分冷却', tone: 'warning' },
    open: { label: '熔断中', tone: 'danger' },
    draining: { label: '摘流中', tone: 'warning' },
    disabled: { label: '已停用', tone: 'neutral' },
    auto_disabled: { label: '自动停用', tone: 'danger' },
  },
  channelForcedStatus: {
    NORMAL: { label: '强制正常', tone: 'info' },
    DRAINING: { label: '临时摘流', tone: 'warning' },
    DISABLED: { label: '临时停用', tone: 'danger' },
  },
  channelHealthEvent: {
    PROBE_OK: { label: '探活成功', tone: 'success' },
    PROBE_FAIL: { label: '探活失败', tone: 'danger' },
    CIRCUIT_OPEN: { label: '触发熔断', tone: 'danger' },
    CIRCUIT_RESET: { label: '解除熔断', tone: 'info' },
    SOFT_BUDGET_DISABLED: { label: '软预算停用', tone: 'warning' },
    RUNTIME_OVERRIDE: { label: '运行时覆盖', tone: 'info' },
  },
  usageMonitorSeverity: {
    INFO: { label: '提示', tone: 'info' },
    WARN: { label: '警告', tone: 'warning' },
    CRITICAL: { label: '严重', tone: 'danger' },
  },
  systemEventSeverity: {
    WARNING: { label: '警告', tone: 'warning' },
    ERROR: { label: '错误', tone: 'danger' },
  },
  usageMonitorStatus: {
    OPEN: { label: '待处理', tone: 'danger' },
    ACKNOWLEDGED: { label: '已确认', tone: 'warning' },
    RESOLVED: { label: '已解决', tone: 'success' },
  },
  usageMonitorRule: {
    SPEND_SPIKE: { label: '费用突增', tone: 'warning' },
    ERROR_BURST: { label: '高频报错', tone: 'danger' },
    HIGH_REJECT_RATE: { label: '高拒绝率', tone: 'warning' },
    KEY_ABUSE: { label: '密钥滥用', tone: 'danger' },
    IP_BLOCK_BURST: { label: 'IP 白名单拦截突增', tone: 'danger' },
  },
} satisfies Record<string, Record<string, StatusMeta>>

export type StatusDomain = keyof typeof statuses

export const { statusMeta, statusLabel } = createStatusLookup(statuses)
