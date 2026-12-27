import { formatProtocolSseError, UpstreamStreamError } from "@gateway/ai";
import { ModelError } from "@gateway/ai/values";
import { BillingError } from "@gateway/billing";
import type { RequestFailure } from "../../../error-response.ts";
import { answerFaultReason } from "../../failures.ts";
import type { AttemptRetrySignal, RequestContext } from "../../types.ts";
import { PolicyBlockError, type StreamResponsePolicy } from "./stream-policy.ts";

export function classifyMidStreamError(error: unknown): RequestFailure {
  const message = error instanceof Error ? error.message : "Upstream stream error";
  if (error instanceof BillingError) return { status: error.httpStatus, code: error.code, message };
  if (error instanceof PolicyBlockError) return { status: error.status, code: error.code, message };
  if (!(error instanceof ModelError))
    return { status: 502, code: "upstream_stream_error", message };
  const providerCode =
    error instanceof UpstreamStreamError && typeof error.provider.code === "string"
      ? error.provider.code
      : undefined;
  return {
    status: error.code === "stream_idle_timeout" ? 504 : error.status,
    code: providerCode ?? error.code,
    message,
  };
}

export function mapStreamRetryReason(
  error: unknown,
): Pick<AttemptRetrySignal, "reason" | "retryAfterMs"> {
  if (!(error instanceof UpstreamStreamError))
    return { reason: error instanceof ModelError ? answerFaultReason(error.code) : "stream_error" };
  const { retry_kind: kind, retry_after_ms: retryAfterMs } = error.provider;
  if (kind === "rate_limit")
    return { reason: "rate_limit", ...(retryAfterMs !== undefined && { retryAfterMs }) };
  return {
    reason: kind === "auth_error" || kind === "quota_depleted" ? "auth_error" : "upstream_5xx",
  };
}

export function brokenStreamFrame(
  { decoded, requestId }: RequestContext,
  { status, code, message }: RequestFailure,
): Uint8Array {
  return formatProtocolSseError(decoded.operation, status, code, message, requestId);
}

export async function flushReviewedAnswer(
  policy: StreamResponsePolicy,
  error: unknown,
  signal: AbortSignal,
): Promise<{ readonly chunks: readonly Uint8Array[]; readonly error: unknown }> {
  if (!policy.active || error instanceof PolicyBlockError) return { chunks: [], error };
  try {
    return { chunks: await policy.finalize(signal), error };
  } catch (reviewError) {
    return { chunks: [], error: reviewError };
  }
}
