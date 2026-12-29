import type { Operation } from "@gateway/ai/values";
import type { FastUpstreamResult } from "@gateway/contracts";
import { protocolErrorResponse } from "../error-response.ts";
import { formatChannelHeaderValue, sanitizeUpstreamContentType } from "./response-headers.ts";

const MAX_ERROR_BYTES = 65_536;

export type UpstreamHeaders = Headers | Readonly<Record<string, string>>;

export function readUpstreamHeader(headers: UpstreamHeaders, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const lower = name.toLowerCase();
  let matched: string | null = null;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      matched = matched === null ? v : `${matched}, ${v}`;
    }
  }
  return matched;
}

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
  if (result.fast) return limit > 0 ? result.body.subarray(0, limit) : new Uint8Array(0);
  const body = result.response.body;
  if (!body || limit <= 0) {
    void body?.cancel().catch(() => undefined);
    return new Uint8Array(0);
  }
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  if (signal.aborted) {
    onAbort();
    reader.releaseLock();
    throw signal.reason ?? new Error("Aborted");
  }
  signal.addEventListener("abort", onAbort, { once: true });
  let reachedEof = false;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      const remaining = limit - total;
      if (value.byteLength <= remaining) {
        parts.push(value);
        total += value.byteLength;
      } else {
        parts.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
    }
    if (!reachedEof) await reader.cancel().catch(() => undefined);
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    if (signal.aborted) throw signal.reason ?? error;
    return new Uint8Array(0);
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {}
  }
  if (signal.aborted) throw signal.reason ?? new Error("Aborted");
  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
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
  const headers = { "x-gateway-channel": formatChannelHeaderValue(input.channelName) };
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
