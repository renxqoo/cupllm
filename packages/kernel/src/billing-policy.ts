export const RESERVATION_MODES = ["off", "shadow", "on"] as const;
export type ReservationMode = (typeof RESERVATION_MODES)[number];

export type IntegerSettingRange = {
  readonly min: number;
  readonly max: number;
  readonly fallback: number;
  readonly zeroDisables?: boolean;
};

export function isWithinSettingRange(
  value: number,
  { min, max, zeroDisables }: IntegerSettingRange,
): boolean {
  if (!Number.isSafeInteger(value)) return false;
  return (value === 0 && zeroDisables === true) || (value >= min && value <= max);
}

export const BILLING_POLICY_RANGES = {
  reservation_input_safety_bps: { min: 10_000, max: 30_000, fallback: 10_000 },
  reservation_output_segment_tokens: {
    min: 256,
    max: 16_384,
    fallback: 1_024,
    zeroDisables: true,
  },
  reservation_min_output_tokens: { min: 16, max: 8_192, fallback: 512 },
  reservation_cache_recover_hits: { min: 1, max: 100, fallback: 5 },
  overdraft_topup_ratio_bps: { min: 0, max: 5_000, fallback: 2_000 },
  overdraft_topup_hold_days: { min: 0, max: 180, fallback: 7 },
  unpaid_org_max_concurrency: { min: 0, max: 1_000, fallback: 3 },
} as const satisfies Record<string, IntegerSettingRange>;

export const MAX_OVERDRAFT_USD_ATOMS = 10_000_000_000n;
export const NEW_DEBT_LIMIT_USD_ATOMS = {
  max: 10_000_000_000_000n,
  fallback: 20_000_000_000n,
} as const;

export type BillingPolicyIntegerKey = keyof typeof BILLING_POLICY_RANGES;
