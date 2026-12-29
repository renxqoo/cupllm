import {
  type SystemEventCode,
  type SystemEventService,
  type SystemEventView,
} from '@gateway/contracts/console-types'

type SystemEventDescription = {
  title: string
  impact: string
  action: string
}

export const SYSTEM_EVENT_SERVICE_LABELS: Record<SystemEventService, string> = {
  gateway: '推理网关',
  worker: '后台任务',
  'console-api': '控制台接口',
  billing: '计费结算',
}

export const SYSTEM_EVENT_DESCRIPTIONS: Record<
  SystemEventCode,
  SystemEventDescription
> = {
  api_key_usage_flush_failed: {
    title: 'API Key 最近使用时间写入失败',
    impact: '仅「最近使用时间」显示会滞后，不影响调用与计费，系统会自动重试。',
    action: '持续出现时检查数据库连接。',
  },
  async_task_calibration_failed: {
    title: '异步任务费用校准失败',
    impact: '该任务暂按预估金额计费，尚未改为实际用量金额。',
    action: '检查该模型的定价公式，系统会自动重试校准。',
  },
  async_task_refund_failed: {
    title: '异步任务退款失败',
    impact: '失败任务的费用尚未退还给客户。',
    action: '系统会自动重试；持续失败时到「异步任务」人工处理。',
  },
  async_task_supplier_cost_unavailable: {
    title: '异步任务的供应商成本无法计算',
    impact: '客户扣费不受影响，但该任务的成本和毛利不准确。',
    action: '检查该模型的供应商成本价与汇率配置。',
  },
  background_response_failed: {
    title: '后台响应执行失败',
    impact: '该后台任务以失败状态结束，客户查询时会看到失败。',
    action: '根据错误信息排查，可让客户重新提交。',
  },
  channel_key_cooldown_persist_failed: {
    title: '渠道密钥冷却状态保存失败',
    impact: '其他网关实例可能暂时不知道该密钥正在冷却，会继续尝试使用。',
    action: '持续出现时检查数据库连接。',
  },
  channel_key_decrypt_failed: {
    title: '渠道密钥无法解密',
    impact: '该密钥完全不可用，所在渠道的可用密钥减少。',
    action: '在「渠道与密钥池」重新录入该密钥，并检查服务的加密密钥配置。',
  },
  charge_unpriced: {
    title: '请求无法计算价格',
    impact: '客户侧失败时该请求未向客户收费；成本侧失败时毛利不准确。',
    action: '在「定价中心」修正该模型的价格公式，再按请求 ID 核对账单。',
  },
  generated_file_register_failed: {
    title: '模型生成的文件登记失败',
    impact: '回答已送达，但客户可能无法下载其中的文件。',
    action: '根据错误信息检查数据库状态。',
  },
  heartbeat_failed: {
    title: '网关心跳写入失败',
    impact: '在线实例数可能不准确。',
    action: '检查该实例到 Redis 的连接。',
  },
  hold_keep_failed: {
    title: '待结算请求的预扣未能保留',
    impact: '结算完成前客户可能重复使用这笔余额，余额可能变为负数。',
    action: '检查 Redis，并关注该请求结算后的客户余额。',
  },
  overdraft_suspended: {
    title: '缓存透支已自动停用',
    impact: '当日平台新增欠款达到上限，今天剩余时间内不再为客户提供透支。',
    action: '到「风控与准入」核对透支上限，并检查欠费组织是否有异常使用。',
  },
  readyz_db_error: {
    title: '数据库健康检查失败',
    impact: '控制台接口曾处于不可用状态。',
    action: '检查数据库是否可连接、迁移是否已执行。',
  },
  reconcile_failed: {
    title: '余额缓存校准失败',
    impact: '部分组织或 Key 的缓存余额暂未与数据库对齐，下一轮会重试。',
    action: '持续出现时检查 Redis。',
  },
  redis_sync_failed: {
    title: '结算后余额未能同步到缓存',
    impact: '账单已正确入库，但缓存余额会短暂滞后，直到下一轮校准。',
    action: '持续出现时检查 Redis。',
  },
  request_log_dropped: {
    title: '请求日志因积压被丢弃',
    impact: '部分请求在「请求日志」中查不到，计费不受影响。',
    action: '检查数据库写入速度与网关负载。',
  },
  request_log_flush_failed: {
    title: '请求日志写入失败',
    impact:
      '「waiting」条会在数据库恢复后补写，「dropped」条已丢失，计费不受影响。',
    action: '检查数据库连接与请求日志分区。',
  },
  response_events_failed: {
    title: '后台响应的流式事件保存失败',
    impact: '客户断线重连后可能缺少部分流式内容。',
    action: '检查数据库连接。',
  },
  response_heartbeat_failed: {
    title: '后台响应心跳更新失败',
    impact: '持续失败时，仍在执行的后台响应可能被判定为已中断。',
    action: '检查数据库连接。',
  },
  response_store_failed: {
    title: '对话响应保存失败',
    impact:
      '客户无法按响应 ID 查询或续接这轮对话。后台回答可能已计费但客户没有拿到结果。',
    action:
      '根据错误信息检查数据库状态。若是后台回答，核对该请求的费用并按需退款。',
  },
  settlement_deferred: {
    title: '结算已转交后台任务',
    impact: '费用暂未入账，已安全保存，后台任务会自动补结算。',
    action: '检查数据库在该时段是否中断。',
  },
  settlement_lost: {
    title: '费用未能入账且未能保存',
    impact: '该请求已送达客户，但费用没有记录，系统不会自动补扣。',
    action: '先按请求 ID 查账单，确认没有入账后，依据下方完整数据人工补账。',
  },
  settlement_recovery_failed: {
    title: '补结算任务执行失败',
    impact: '待入账的费用暂时没有处理，下一轮会重试。',
    action: '检查数据库与 Redis。',
  },
  settlement_refused: {
    title: '费用被数据库拒绝入账',
    impact: '该请求费用尚未入账，对应金额保持预扣，每小时自动重试一次。',
    action: '根据错误信息修正数据原因，修正后会自动入账。',
  },
  settlement_retry: {
    title: '结算正在重试',
    impact: '费用入账延迟，数据已安全保存，不会丢失。',
    action: '持续出现时检查数据库连接与锁等待。',
  },
  settlement_unreadable: {
    title: '待结算记录无法读取',
    impact: '该请求费用尚未入账，记录已单独保存，不影响其他结算。',
    action:
      '在 Redis 的 settlements:unreadable 中按请求 ID 取出记录，人工补账。',
  },
  signup_bonus_sync_failed: {
    title: '注册赠金未能同步到缓存',
    impact: '赠金已入账，但该组织可能要等下一轮校准后才能使用。',
    action: '持续出现时检查 Redis。',
  },
  snapshot_reload_failed: {
    title: '网关配置刷新失败',
    impact: '网关继续使用旧配置，刚修改的渠道、价格或设置尚未生效。',
    action: '根据错误信息检查数据库与最近的配置修改。',
  },
  soft_budget_fx_missing: {
    title: '渠道软预算缺少汇率',
    impact: '该渠道的预算保护没有生效，超出预算也不会自动停用。',
    action: '在「币种与汇率」补充所需汇率。',
  },
  spend_spike_threshold_fx_missing: {
    title: '费用突增检测缺少汇率',
    impact: '该币种组织的费用突增告警没有生效。',
    action: '在「币种与汇率」补充所需汇率。',
  },
  stream_checkpoint_retry: {
    title: '流式检查点写入瞬时重试',
    impact: '预扣覆盖内的流式回答未中断，系统已在后台自动重试检查点写入。',
    action: '持续出现时检查数据库与 Redis 写入延迟。',
  },
  stream_settlement_failed: {
    title: '流式请求结算失败',
    impact: '该请求的费用可能没有入账。',
    action: '按请求 ID 在「请求日志与账单」核对是否已有账单。',
  },
  unhandled_error: {
    title: '接口发生未知错误',
    impact: '用户收到了「内部错误」，该次请求失败。',
    action: '根据下方原始错误信息排查，影响对象为出错的接口。',
  },
  worker_job_failed: {
    title: '后台任务执行失败',
    impact: '该任务本轮没有完成，下一轮会重试，影响对象为任务名称。',
    action: '持续出现时根据错误信息排查。',
  },
}

const WORKER_JOB_LABELS: Record<string, string> = {
  rollups: '用量汇总',
  holds: '预扣清理与余额校准',
  maintenance: '账务与数据维护',
  systemEvents: '系统事件补写',
  health: '渠道健康检查',
  asyncTasks: '异步任务处理',
  alerts: '告警与邮件投递',
  usageMonitor: '异常用量检测',
  pricing: '价格同步',
  config_invalidation: '配置变更通知',
}

export function systemEventSubject({
  code,
  subject,
}: Pick<SystemEventView, 'code' | 'subject'>): string {
  if (!subject) return '整个服务'
  return code === 'worker_job_failed'
    ? (WORKER_JOB_LABELS[subject] ?? subject)
    : subject
}
