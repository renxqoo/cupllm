import { assertSafeRelativePath } from "@gateway/ai/values";
import { z } from "zod";
import { atomsSchema, currencySchema, MAX_SAFE_TPM_LIMIT_NUMBER } from "./billing.ts";
import { hasControlChar, headerNameSchema, headerValueSchema } from "./url.ts";

function isSafeBalanceProbePath(value: string): boolean {
  if (hasControlChar(value)) return false;
  try {
    assertSafeRelativePath(value);
    return true;
  } catch {
    return false;
  }
}

export const channelBalanceProbeConfigSchema = z
  .object({
    path: z
      .string()
      .refine((v) => !hasControlChar(v), "Invalid relative balance_probe path")
      .pipe(
        z
          .string()
          .trim()
          .min(1)
          .max(256)
          .refine(isSafeBalanceProbePath, "Invalid relative balance_probe path"),
      ),
    format: z.enum(["deepseek", "openrouter", "moonshot", "siliconflow", "oneapi"]).optional(),
    currency: currencySchema.optional(),
    origin_relative: z.boolean().optional(),
    user_id: z
      .string()
      .refine((v) => !hasControlChar(v), "Invalid user_id header value")
      .pipe(z.string().trim().min(1).max(128))
      .optional(),
  })
  .strict();

export const channelTimeoutsSchema = z
  .object({
    connect_timeout_ms: z.number().int().min(100).max(60_000).optional(),
    first_content_timeout_ms: z.number().int().min(1_000).max(1_800_000).optional(),
    stream_idle_timeout_ms: z.number().int().min(1_000).max(1_800_000).optional(),
  })
  .strict();

export const channelCacheAffinitySchema = z
  .object({
    cache_ttl_ms: z.number().int().min(10_000).max(86_400_000).optional(),
    extended_cache_ttl_ms: z.number().int().min(10_000).max(86_400_000).optional(),
    min_cache_tokens: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

export const channelHealthProbeConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    interval_ms: z.number().int().min(5_000).max(3_600_000).optional(),
    mode: z.enum(["models", "chat_minimal"]).optional(),
    upstream_model: z.string().trim().min(1).max(200).optional(),
    stream: z.boolean().optional(),
    samples: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    success_threshold: z.number().int().min(1).max(10).optional(),
    timeout_ms: z.number().int().min(500).max(30_000).optional(),
  })
  .strict();

export const channelQuarantineConfigSchema = z
  .object({
    auth_error_ms: z.number().int().min(5_000).max(86_400_000).optional(),
    quota_depleted_ms: z.number().int().min(5_000).max(86_400_000).optional(),
    key_cooldown_ms: z.number().int().min(1_000).max(3_600_000).optional(),
  })
  .strict();

const TRANSPORT_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "content-type",
  "content-encoding",
  "transfer-encoding",
  "upgrade",
  "expect",
  "te",
  "trailer",
]);

export const channelAuthSchema = z.discriminatedUnion("scheme", [
  z.object({ scheme: z.literal("none") }).strict(),
  z.object({ scheme: z.literal("bearer") }).strict(),
  z
    .object({
      scheme: z.literal("header"),
      header_name: headerNameSchema.refine(
        (name) => !TRANSPORT_HEADERS.has(name.toLowerCase()),
        "This header is managed by the gateway",
      ),
      prefix: z
        .string()
        .max(64)
        .regex(/^[\x20-\x7e]*$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      scheme: z.literal("query"),
      param_name: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
    })
    .strict(),
]);

export const channelRoutingPolicySchema = z
  .object({
    zdr: z.boolean().optional(),
    region: z.string().trim().min(1).max(64).optional(),
    extra_headers: z.record(headerNameSchema, headerValueSchema).optional(),
    auth: channelAuthSchema.optional(),
    data_collection: z.enum(["allow", "deny"]).optional(),
    quantization: z.string().trim().min(1).max(64).optional(),
    tags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    tpm_limit: z.number().int().min(1).max(MAX_SAFE_TPM_LIMIT_NUMBER).optional(),
    timeouts: channelTimeoutsSchema.optional(),
    cache_affinity: channelCacheAffinitySchema.optional(),
    health_probe: channelHealthProbeConfigSchema.optional(),
    quarantine: channelQuarantineConfigSchema.optional(),
    balance_probe: channelBalanceProbeConfigSchema.optional(),
  })
  .strict();

export type ChannelRoutingPolicy = z.infer<typeof channelRoutingPolicySchema>;

export const cache429InPlaceRetrySchema = z
  .object({
    enabled: z.boolean().optional(),
    min_input_tokens: z.number().int().min(0).max(1_000_000).optional(),
    max_wait_ms: z.number().int().min(100).max(10_000).optional(),
  })
  .strict();

export const routeRetryPolicySchema = z
  .object({
    max_attempts: z.number().int().min(1).max(10).optional(),
    retry_on_ambiguous: z.boolean().optional(),
    connect_timeout_ms: z.number().int().min(100).max(60_000).optional(),
    first_content_timeout_ms: z.number().int().min(100).max(1_800_000).optional(),
    stream_idle_timeout_ms: z.number().int().min(1_000).max(1_800_000).optional(),
    total_first_content_budget_ms: z.number().int().min(1_000).max(1_800_000).optional(),
    allow_final_attempt_no_abort: z.boolean().optional(),
    ambiguous_retry_max_input_tokens: z.number().int().min(0).max(10_000_000).optional(),
    ambiguous_retry_max_cost_atoms: atomsSchema.optional(),
    cache_429_in_place_retry: cache429InPlaceRetrySchema.optional(),
  })
  .strict();

export type RouteRetryPolicyContract = z.infer<typeof routeRetryPolicySchema>;
