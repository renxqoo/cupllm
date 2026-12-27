import {
  BILLING_POLICY_RANGES,
  type BillingPolicyIntegerKey,
  type IntegerSettingRange,
  isWithinSettingRange,
  MAX_OVERDRAFT_USD_ATOMS,
  NEW_DEBT_LIMIT_USD_ATOMS,
  RESERVATION_MODES,
} from "@gateway/kernel";
import { z } from "zod";
import { atomsSchema, currencySchema } from "./billing.ts";

const integerSetting = (key: BillingPolicyIntegerKey) => {
  const range: IntegerSettingRange = BILLING_POLICY_RANGES[key];
  return z
    .number()
    .int()
    .min(range.zeroDisables ? 0 : range.min)
    .max(range.max)
    .refine((value) => isWithinSettingRange(value, range))
    .optional();
};

const overdraftLimitsSchema = z
  .record(currencySchema, atomsSchema)
  .refine(({ USD }) => USD === undefined || BigInt(USD) <= MAX_OVERDRAFT_USD_ATOMS, {
    path: ["USD"],
    message: "The overdraft limit cannot exceed 10 USD",
  });

export const billingPolicySettingsShape = {
  reservation_input_safety_bps: integerSetting("reservation_input_safety_bps"),
  reservation_output_segment_tokens: integerSetting("reservation_output_segment_tokens"),
  reservation_min_output_tokens: integerSetting("reservation_min_output_tokens"),
  reservation_cache_mode: z.enum(RESERVATION_MODES).optional(),
  reservation_cache_recover_hits: integerSetting("reservation_cache_recover_hits"),
  overdraft_limit_by_currency: overdraftLimitsSchema.optional(),
  overdraft_topup_ratio_bps: integerSetting("overdraft_topup_ratio_bps"),
  overdraft_topup_hold_days: integerSetting("overdraft_topup_hold_days"),
  overdraft_daily_new_debt_limit_usd_atoms: atomsSchema
    .refine((value) => BigInt(value) <= NEW_DEBT_LIMIT_USD_ATOMS.max)
    .optional(),
  unpaid_org_max_concurrency: integerSetting("unpaid_org_max_concurrency"),
  unpaid_org_strict_input: z.boolean().optional(),
  reservation_session_evidence_mode: z.enum(RESERVATION_MODES).optional(),
  session_key_affinity_enabled: z.boolean().optional(),
};
