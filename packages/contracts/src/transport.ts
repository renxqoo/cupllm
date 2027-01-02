import { GatewayError } from "./errors.ts";

export type UpstreamPhase =
  | "dns_start"
  | "dns_end"
  | "wait_start"
  | "wait_end"
  | "dial_start"
  | "tcp_ready"
  | "tls_ready"
  | "connection_ready"
  | "connection_reused"
  | "request_written"
  | "response_headers";

export type UpstreamTimingObserver = (phase: UpstreamPhase, at: number) => void;

export type FastUpstreamResult =
  | {
      fast: true;
      status: number;
      contentType: string;
      headers: Headers | Record<string, string>;
      body: Uint8Array;
    }
  | { fast: false; response: Response };

export type CancelRegistrar = (onCancel: (reason: unknown) => void) => () => void;

export class UpstreamPreDispatchError extends GatewayError {
  constructor(
    code:
      | "unsafe_upstream"
      | "upstream_dns"
      | "upstream_not_dispatched"
      | "upstream_capacity"
      | "upstream_tls"
      | "upstream_connect",
    message: string,
    cause?: unknown,
  ) {
    super(code === "upstream_capacity" ? 503 : 502, code, message);
    this.cause = cause;
  }
}

const BODY_BLOCK_BYTES = 64 * 1024;

function appendBodyChunk(chunks: Uint8Array<ArrayBuffer>[], value: Uint8Array): void {
  if (chunks.length < 8 || value.byteLength >= BODY_BLOCK_BYTES) {
    chunks.push(new Uint8Array(value));
    return;
  }
  const tail = chunks[chunks.length - 1]!;
  const offset = tail.byteLength;
  const end = offset + value.byteLength;
  if (end <= tail.buffer.maxByteLength) {
    tail.buffer.resize(end);
    tail.set(value, offset);
    return;
  }
  const block = new Uint8Array(
    new ArrayBuffer(value.byteLength, { maxByteLength: BODY_BLOCK_BYTES }),
  );
  block.set(value);
  chunks.push(block);
}

export async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal?: AbortSignal,
  onBytes?: (bytes: number) => void,
  onLimit?: (observedBytes: number) => void,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const result = await reader.read();
      if (result.done) break;
      if (result.value.byteLength === 0) continue;
      size += result.value.byteLength;
      if (size > maxBytes) {
        onLimit?.(size);
        throw new GatewayError(413, "body_too_large", "Payload exceeds the configured size limit");
      }
      onBytes?.(result.value.byteLength);
      appendBodyChunk(chunks, result.value);
    }
    signal?.throwIfAborted();
    if (chunks.length === 1) return chunks[0]!;
    onBytes?.(size);
    const output = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    chunks.length = 0;
    onBytes?.(-size);
    return output;
  } catch (error) {
    abort();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}
