import { GatewayError } from "@gateway/contracts";
import {
  CRLF,
  EMPTY_BUF,
  HEADER_END,
  isValidHttpHeaderName,
  isValidHttpHeaderValue,
  MAX_HEADER_BYTES,
  type ActiveExchange,
  type PooledConn,
} from "./bun-http1-codec.ts";

const MAX_CHUNK_SIZE_LINE_BYTES = 4096;

function areValidChunkedTrailers(block: string): boolean {
  const lines = block.split("\r\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length === 0) return false;
    const colon = line.indexOf(":");
    if (colon <= 0) return false;
    if (!isValidHttpHeaderName(line.slice(0, colon))) return false;
    if (!isValidHttpHeaderValue(line.slice(colon + 1))) return false;
  }
  return true;
}

export type ParsedChunkSizeLine =
  | { readonly kind: "need_more" }
  | { readonly kind: "ok"; readonly size: number; readonly nextOffset: number }
  | { readonly kind: "error"; readonly message: string };

export type ChunkedFeedCallbacks = {
  emitBodyChunk: (conn: PooledConn, ex: ActiveExchange, chunk: Uint8Array) => void;
  closeBodySink: (ex: ActiveExchange) => void;
  failExchange: (conn: PooledConn, ex: ActiveExchange, err: unknown) => void;
  finishSuccess: (conn: PooledConn, ex: ActiveExchange, reuse: boolean) => void;
};

export function parseChunkSizeLine(buf: Buffer, offset: number): ParsedChunkSizeLine {
  const idx = buf.indexOf(CRLF, offset);
  if (idx === -1) {
    if (buf.byteLength - offset > MAX_CHUNK_SIZE_LINE_BYTES) {
      return { kind: "error", message: "Chunk size line too long" };
    }
    return { kind: "need_more" };
  }
  if (idx - offset > MAX_CHUNK_SIZE_LINE_BYTES) {
    return { kind: "error", message: "Chunk size line too long" };
  }
  let p = offset;
  let size = 0;
  let hexDigits = 0;
  let overflow = false;
  while (p < idx) {
    const b = buf[p]!;
    let d: number;
    if (b >= 48 && b <= 57) d = b - 48;
    else if (b >= 97 && b <= 102) d = b - 87;
    else if (b >= 65 && b <= 70) d = b - 55;
    else break;
    size = size * 16 + d;
    if (!Number.isSafeInteger(size)) overflow = true;
    hexDigits++;
    p++;
  }
  while (p < idx && (buf[p] === 32 || buf[p] === 9)) p++;
  if (p < idx) {
    if (buf[p] === 59) {
      for (let q = p + 1; q < idx; q++) {
        const c = buf[q]!;
        if ((c < 32 && c !== 9) || c === 127) {
          return { kind: "error", message: "Invalid chunk line" };
        }
      }
    } else {
      for (let q = p; q < idx; q++) {
        const c = buf[q]!;
        if ((c < 32 && c !== 9) || c === 127) {
          return { kind: "error", message: "Invalid chunk line" };
        }
      }
      return { kind: "error", message: "Invalid chunk size" };
    }
  }
  if (hexDigits === 0) {
    return { kind: "error", message: "Invalid chunk size" };
  }
  if (overflow) {
    return { kind: "error", message: "Chunk size overflow" };
  }
  return { kind: "ok", size, nextOffset: idx + 2 };
}

export function tryDecodeCompleteChunked(
  buf: Buffer,
  maxBytes: number,
): { body: Uint8Array; extra: boolean } | null {
  const len = buf.byteLength;
  let offset = 0;
  let first: Buffer | null = null;
  let parts: Buffer[] | null = null;
  let total = 0;
  while (offset < len) {
    const parsed = parseChunkSizeLine(buf, offset);
    if (parsed.kind !== "ok") return null;
    offset = parsed.nextOffset;
    const size = parsed.size;
    if (size === 0) {
      if (len - offset < 2 || buf[offset] !== 13 || buf[offset + 1] !== 10) return null;
      offset += 2;
      const body =
        first === null
          ? EMPTY_BUF
          : parts === null
            ? Buffer.from(first)
            : Buffer.concat(parts, total);
      return { body, extra: offset !== len };
    }
    if (total + size > maxBytes || offset + size + 2 > len) return null;
    if (buf[offset + size] !== 13 || buf[offset + size + 1] !== 10) return null;
    const slice = buf.subarray(offset, offset + size);
    if (first === null) {
      first = slice;
    } else {
      if (parts === null) parts = [first];
      parts.push(slice);
    }
    total += size;
    offset += size + 2;
  }
  return null;
}

export function createChunkedBodyFeeder({
  emitBodyChunk,
  closeBodySink,
  failExchange,
  finishSuccess,
}: ChunkedFeedCallbacks) {
  return function feedChunked(conn: PooledConn, ex: ActiveExchange, data: Buffer): void {
    const buf = ex.chunkBuf.byteLength > 0 ? Buffer.concat([ex.chunkBuf, data]) : data;
    let offset = 0;
    let pendingFirst: Buffer | null = null;
    let pendingParts: Buffer[] | null = null;
    let pendingBytes = 0;

    const flushPending = () => {
      if (pendingFirst === null) return;
      if (pendingParts === null) {
        const chunk = Buffer.from(pendingFirst);
        pendingFirst = null;
        pendingBytes = 0;
        emitBodyChunk(conn, ex, chunk);
      } else {
        const merged = Buffer.concat(pendingParts, pendingBytes);
        pendingFirst = null;
        pendingParts = null;
        pendingBytes = 0;
        emitBodyChunk(conn, ex, merged);
      }
    };

    const completeChunked = (nextOffset: number) => {
      ex.chunkState = { phase: "done" };
      ex.chunkBuf = EMPTY_BUF;
      flushPending();
      if (ex.finished) return;
      closeBodySink(ex);
      finishSuccess(conn, ex, nextOffset === buf.byteLength);
    };

    const failChunked = (message: string) => {
      flushPending();
      failExchange(conn, ex, new GatewayError(502, "invalid_upstream", message));
    };

    while (offset < buf.byteLength && !ex.finished) {
      const st = ex.chunkState;
      if (st.phase === "size") {
        const parsed = parseChunkSizeLine(buf, offset);
        if (parsed.kind === "need_more") break;
        if (parsed.kind === "error") {
          failChunked(parsed.message);
          return;
        }
        offset = parsed.nextOffset;
        ex.chunkState =
          parsed.size === 0 ? { phase: "trailers" } : { phase: "data", remaining: parsed.size };
      } else if (st.phase === "data") {
        const avail = buf.byteLength - offset;
        const take = Math.min(avail, st.remaining);
        if (take > 0) {
          const slice = buf.subarray(offset, offset + take);
          if (pendingFirst === null) {
            pendingFirst = slice;
            pendingBytes = take;
          } else {
            if (pendingParts === null) pendingParts = [pendingFirst];
            pendingParts.push(slice);
            pendingBytes += take;
          }
          offset += take;
          st.remaining -= take;
        }
        if (st.remaining === 0) {
          ex.chunkState = { phase: "data_crlf" };
        }
      } else if (st.phase === "data_crlf") {
        if (buf.byteLength - offset < 2) break;
        if (buf[offset] !== 13 || buf[offset + 1] !== 10) {
          failChunked("Malformed chunk terminator");
          return;
        }
        offset += 2;
        ex.chunkState = { phase: "size" };
      } else if (st.phase === "trailers") {
        if (buf.byteLength - offset >= 2 && buf[offset] === 13 && buf[offset + 1] === 10) {
          completeChunked(offset + 2);
          return;
        }
        const end = buf.indexOf(HEADER_END, offset);
        if (end === -1) {
          if (buf.byteLength - offset > MAX_HEADER_BYTES) {
            failChunked("Upstream chunked trailers too large");
            return;
          }
          break;
        }
        if (end - offset > MAX_HEADER_BYTES) {
          failChunked("Upstream chunked trailers too large");
          return;
        }
        if (!areValidChunkedTrailers(buf.toString("latin1", offset, end))) {
          failChunked("Malformed chunked trailer");
          return;
        }
        completeChunked(end + 4);
        return;
      } else {
        break;
      }
    }

    flushPending();
    if (ex.finished) {
      ex.chunkBuf = EMPTY_BUF;
      return;
    }
    ex.chunkBuf = offset < buf.byteLength ? Buffer.from(buf.subarray(offset)) : EMPTY_BUF;
  };
}
