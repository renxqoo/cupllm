import {
  BILLING_POLICY_RANGES,
  type IntegerSettingRange,
  isWithinSettingRange,
  RESERVATION_MODES,
  type ReservationMode,
} from '@gateway/kernel'
import { type PlatformSettingsMap } from '@/api/ops'

const INTEGER_FIELDS = {
  reservation_input_safety_bps: {
    label: '输入预扣倍数（基点）',
    range: BILLING_POLICY_RANGES.reservation_input_safety_bps,
  },
  reservation_output_segment_tokens: {
    label: '输出分段冻结 Token',
    range: BILLING_POLICY_RANGES.reservation_output_segment_tokens,
  },
  reservation_min_output_tokens: {
    label: '最低有效输出 Token',
    range: BILLING_POLICY_RANGES.reservation_min_output_tokens,
  },
  reservation_cache_recover_hits: {
    label: '恢复所需连续命中次数',
    range: BILLING_POLICY_RANGES.reservation_cache_recover_hits,
  },
  overdraft_topup_ratio_bps: {
    label: '透支占净充值比例（基点）',
    range: BILLING_POLICY_RANGES.overdraft_topup_ratio_bps,
  },
  overdraft_topup_hold_days: {
    label: '充值满几天才计入',
    range: BILLING_POLICY_RANGES.overdraft_topup_hold_days,
  },
  unpaid_org_max_concurrency: {
    label: '未付费组织最大并发',
    range: BILLING_POLICY_RANGES.unpaid_org_max_concurrency,
  },
  signup_bonus_ip_daily_limit: {
    label: '同一 IP 每日赠金次数',
    range: { min: 1, max: 1_000, fallback: 3 },
  },
} as const satisfies Record<
  string,
  { label: string; range: IntegerSettingRange }
>

export type BillingPolicyIntegerField = keyof typeof INTEGER_FIELDS
export type BillingPolicySwitchField =
  | 'unpaid_org_strict_input'
  | 'signup_bonus_requires_verified_email'
  | 'session_key_affinity_enabled'

export type BillingPolicyModeField =
  'reservation_session_evidence_mode' | 'reservation_cache_mode'

export type BillingPolicyForm = Record<BillingPolicyIntegerField, string> &
  Record<BillingPolicySwitchField, boolean> &
  Record<BillingPolicyModeField, ReservationMode>

export function billingPolicyLabel(field: BillingPolicyIntegerField): string {
  return INTEGER_FIELDS[field].label
}

const readMode = (value: unknown): ReservationMode =>
  RESERVATION_MODES.find((mode) => mode === value) ?? 'shadow'

export function readBillingPolicyForm(
  settings: PlatformSettingsMap
): BillingPolicyForm {
  const read = (field: BillingPolicyIntegerField) =>
    String(settings[field] ?? INTEGER_FIELDS[field].range.fallback)
  return {
    reservation_input_safety_bps: read('reservation_input_safety_bps'),
    reservation_output_segment_tokens: read(
      'reservation_output_segment_tokens'
    ),
    reservation_min_output_tokens: read('reservation_min_output_tokens'),
    reservation_cache_recover_hits: read('reservation_cache_recover_hits'),
    overdraft_topup_ratio_bps: read('overdraft_topup_ratio_bps'),
    overdraft_topup_hold_days: read('overdraft_topup_hold_days'),
    reservation_session_evidence_mode: readMode(
      settings.reservation_session_evidence_mode
    ),
    reservation_cache_mode: readMode(settings.reservation_cache_mode),
    unpaid_org_max_concurrency: read('unpaid_org_max_concurrency'),
    signup_bonus_ip_daily_limit: read('signup_bonus_ip_daily_limit'),
    unpaid_org_strict_input: settings.unpaid_org_strict_input !== false,
    session_key_affinity_enabled:
      settings.session_key_affinity_enabled !== false,
    signup_bonus_requires_verified_email:
      settings.signup_bonus_requires_verified_email !== false,
  }
}

export function parseBillingPolicyForm(form: BillingPolicyForm) {
  const parse = (field: BillingPolicyIntegerField): number => {
    const label = billingPolicyLabel(field)
    const range: IntegerSettingRange = INTEGER_FIELDS[field].range
    const text = form[field].trim()
    const value = Number(text)
    if (text === '' || !isWithinSettingRange(value, range))
      throw new Error(
        `${label}必须为 ${range.zeroDisables ? '0 或 ' : ''}${range.min.toLocaleString('en-US')}–${range.max.toLocaleString('en-US')} 整数`
      )
    return value
  }
  return {
    reservation_input_safety_bps: parse('reservation_input_safety_bps'),
    reservation_output_segment_tokens: parse(
      'reservation_output_segment_tokens'
    ),
    reservation_min_output_tokens: parse('reservation_min_output_tokens'),
    reservation_cache_recover_hits: parse('reservation_cache_recover_hits'),
    overdraft_topup_ratio_bps: parse('overdraft_topup_ratio_bps'),
    overdraft_topup_hold_days: parse('overdraft_topup_hold_days'),
    reservation_session_evidence_mode: form.reservation_session_evidence_mode,
    reservation_cache_mode: form.reservation_cache_mode,
    unpaid_org_max_concurrency: parse('unpaid_org_max_concurrency'),
    signup_bonus_ip_daily_limit: parse('signup_bonus_ip_daily_limit'),
    unpaid_org_strict_input: form.unpaid_org_strict_input,
    session_key_affinity_enabled: form.session_key_affinity_enabled,
    signup_bonus_requires_verified_email:
      form.signup_bonus_requires_verified_email,
  }
}
