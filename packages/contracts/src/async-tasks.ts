import { z } from "zod";

export const asyncTaskOperationSchema = z.enum(["videos", "batches"]);
export const asyncTaskStatusSchema = z.enum([
  "QUEUED",
  "PROCESSING",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
]);
export const asyncTaskRefundEligibilitySchema = z.enum([
  "PENDING",
  "AUTO_REFUNDED",
  "DENIED_USER_CANCELLED",
  "DENIED_POLICY_OR_CLIENT",
  "DENIED_UPSTREAM_BILLED",
  "DENIED_ABUSE_LIMIT",
  "MANUAL_REVIEW",
  "NOT_APPLICABLE",
]);

export const resolveAsyncTaskInputSchema = z
  .object({
    action: z.enum(["REFUND", "DENY"]),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

export type ResolveAsyncTaskInput = z.infer<typeof resolveAsyncTaskInputSchema>;
