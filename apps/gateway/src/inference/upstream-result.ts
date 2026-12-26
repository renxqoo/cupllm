import type { Operation } from "@gateway/ai/values";
import { readBounded, type FastUpstreamResult } from "@gateway/contracts";
import { protocolErrorResponse } from "../error-response.ts";
import { sanitizeUpstreamContentType } from "./types.ts";

const MAX_ERROR_BYTES = 65_536;

export type UpstreamHeaders = Headers | Readonly<Record<string, string>>;

export function readUpstreamHead(result: FastUpstreamResult): {
  readonly status: number;
  readonly headers: UpstreamHeaders;
  readonly contentType: string;
} {
  if (result.fast)
    return { status: result.status, headers: result.headers, contentType: result.contentType };
  const { status, headers } = result.response;
  return { status, headers, contentType: headers.get("content-type") ?? "" };
}

export async function readUpstreamError(
  result: FastUpstreamResult,
  maxBodyBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const limit = Math.min(maxBodyBytes, MAX_ERROR_BYTES);
  if (result.fast) return result.body.subarray(0, limit);
  try {
    return await readBounded(result.response.body, limit, signal);
  } catch {
    void result.response.body?.cancel().catch(() => undefined);
    return new Uint8Array(0);
  }
}

export function relayUpstreamError(input: {
  readonly operation: Operation;
  readonly requestId: string;
  readonly channelName: string;
  readonly status: number;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}): Response {
  const { operation, requestId, status, bytes } = input;
  const headers = { "x-gateway-channel": input.channelName };
  if (bytes.byteLength === 0) {
    const message = `Upstream returned HTTP ${status}`;
    const failure = { status, code: "upstream_client_error", message };
    return protocolErrorResponse({ operation, requestId, headers, failure });
  }
  return new Response(bytes as BodyInit, {
    status,
    headers: {
      ...headers,
      "content-type": sanitizeUpstreamContentType(
        input.contentType,
        "application/json",
        "application/octet-stream",
      ),
      "x-request-id": requestId,
    },
  });
}
