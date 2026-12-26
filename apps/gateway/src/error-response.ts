import { formatProtocolError } from "@gateway/ai";
import type { Operation } from "@gateway/ai/values";

export type RequestFailure = {
  readonly status: number;
  readonly code: string;
  readonly message: string;
};

export function protocolErrorResponse(input: {
  readonly operation: Operation;
  readonly requestId: string;
  readonly failure: RequestFailure;
  readonly headers?: Record<string, string> | undefined;
  readonly extra?: Record<string, unknown> | undefined;
}): Response {
  const { operation, requestId, failure, headers, extra } = input;
  const { status, code, message } = failure;
  return new Response(
    JSON.stringify(formatProtocolError(operation, status, code, message, requestId, extra)),
    {
      status,
      headers: { ...headers, "content-type": "application/json", "x-request-id": requestId },
    },
  );
}
