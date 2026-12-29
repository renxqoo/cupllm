import { UpstreamStreamError } from "@gateway/ai";
import { ModelError } from "@gateway/ai/values";
import { BillingError, QuotaUnavailableError } from "@gateway/billing";
import { isPgUnavailable } from "@gateway/db";
import { DomainError } from "@gateway/kernel";
import type { RequestFailure } from "../error-response.ts";

export const CLIENT_ABORTED: RequestFailure = {
  status: 499,
  code: "client_aborted",
  message: "Client disconnected",
};

export const GATEWAY_DRAINING: RequestFailure = {
  status: 503,
  code: "gateway_draining",
  message: "Gateway is shutting down",
};

export const BILLING_UNAVAILABLE: RequestFailure = {
  status: 503,
  code: "billing_unavailable",
  message: "Billing storage is unavailable",
};
export const HOLD_EXHAUSTED: RequestFailure = {
  status: 402,
  code: "insufficient_balance",
  message: "Insufficient balance to continue the answer",
};

const ANSWER_FORMAT_CODES: ReadonlySet<string> = new Set([
  "conversion_limit",
  "conversion_loss",
  "invalid_upstream",
  "invalid_upstream_json",
  "invalid_upstream_usage",
]);

const NON_UPSTREAM_SERVER_CODES: ReadonlySet<string> = new Set([
  "internal_error",
  "quota_unavailable",
  "database_unavailable",
  "gateway_draining",
  "billing_unavailable",
  "settlement_claimed",
  "QUOTA_HYDRATION_FAILED",
  "INVALID_STATE",
]);

export function answerFaultReason(
  code: string,
): "invalid_answer" | "upstream_5xx" | "stream_error" {
  if (ANSWER_FORMAT_CODES.has(code)) return "invalid_answer";
  return code === "provider_failed" ? "upstream_5xx" : "stream_error";
}

export const isUpstreamFault = (failure: RequestFailure): boolean =>
  failure.status >= 500 &&
  !NON_UPSTREAM_SERVER_CODES.has(failure.code) &&
  !failure.code.startsWith("moderation_") &&
  !failure.code.startsWith("policy_");

export function isTerminalClientError(error: unknown): boolean {
  if (error instanceof UpstreamStreamError) {
    return error.provider.retry_kind === "client_error";
  }
  return (
    error instanceof ModelError &&
    ((error.status >= 400 && error.status < 500) ||
      error.code.startsWith("moderation_") ||
      error.code.startsWith("policy_"))
  );
}

function isClientCeilingDomainError(error: unknown): error is DomainError {
  return (
    error instanceof DomainError &&
    (error.code === "billing_ceiling" || error.code === "input_reservation_ceiling")
  );
}

export function describeError(error: unknown): RequestFailure {
  if (error instanceof ModelError) return error;
  if (error instanceof QuotaUnavailableError)
    return {
      status: 503,
      code: "quota_unavailable",
      message: "Quota service is temporarily unavailable",
    };
  if (isPgUnavailable(error))
    return {
      status: 503,
      code: "database_unavailable",
      message: "Billing database is temporarily unavailable",
    };
  if (error instanceof BillingError)
    return { status: error.httpStatus, code: error.code, message: error.message };
  if (isClientCeilingDomainError(error))
    return { status: 400, code: error.code, message: error.message };
  return { status: 500, code: "internal_error", message: "Internal gateway error" };
}
