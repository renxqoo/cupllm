import { z } from "zod";

export const inferenceLogAttemptSchema = z
  .object({
    channel_id: z.uuid(),
    channel_key_hint: z.string().max(64).nullable().optional(),
    upstream_model: z.string().min(1).max(200),
    status: z.number().int().min(100).max(599),
    latency_ms: z.number().int().min(0),
    ttft_ms: z.number().int().min(0).nullable().optional(),
    retry_kind: z.string().max(64).nullable().optional(),
    error_code: z.string().max(128).nullable().optional(),
  })
  .strict();

export type InferenceLogAttemptContract = z.infer<typeof inferenceLogAttemptSchema>;
