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

export function answerFaultReason(
  code: string,
): "invalid_answer" | "upstream_5xx" | "stream_error" {
  if (ANSWER_FORMAT_CODES.has(code)) return "invalid_answer";
  return code === "provider_failed" ? "upstream_5xx" : "stream_error";
}

export const isUpstreamFault = (failure: RequestFailure): boolean =>
  failure.status >= 500 &&
  failure !== GATEWAY_DRAINING &&
  failure !== BILLING_UNAVAILABLE &&
  !failure.code.startsWith("moderation_") &&
  !failure.code.startsWith("policy_");
