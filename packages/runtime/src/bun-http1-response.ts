import { PassThrough, Readable, pipeline } from "node:stream";
import { GatewayError } from "@gateway/contracts";
import { createChunkedBodyFeeder, tryDecodeCompleteChunked } from "./bun-http1-chunked.ts";
import {
  FAST_BUFFER_MAX,
  HEADER_END,
  MAX_HEADER_BYTES,
  MAX_INFORMATIONAL,
  SSE_CONTENT_TYPE_PATTERN,
  STREAM_HIGH_WATER_BYTES,
  parseHeadersBlock,
  type ActiveExchange,
  type PooledConn,
} from "./bun-http1-codec.ts";
import {
  canDecompressEncodings,
  createDecompressionChain,
  parseContentEncodings,
} from "./http-response-decode.ts";
import { markUpstream } from "./transport-timing.ts";

type ParsedHeadersBlock = ReturnType<typeof parseHeadersBlock>;

type PausableSocket = Bun.Socket<PooledConn> & {
  pause?: () => void;
  resume?: () => void;
};

function pauseSocket(conn: PooledConn): void {
  if (conn.readPaused || conn.closed) return;
  const sock = conn.socket as PausableSocket | null;
  if (!sock || typeof sock.pause !== "function") return;
  conn.readPaused = true;
  try {
    sock.pause();
  } catch {
    conn.readPaused = false;
  }
}

function resumeSocket(conn: PooledConn): void {
  if (!conn.readPaused || conn.closed) return;
  conn.readPaused = false;
  const sock = conn.socket as PausableSocket | null;
  if (!sock || typeof sock.resume !== "function") return;
  try {
    sock.resume();
  } catch {
    void 0;
  }
}

export function createHttp1ResponseHandler({
  cancelActiveExchange,
  failExchange,
  finishSuccess,
  createResponse,
}: {
  cancelActiveExchange: (conn: PooledConn, ex: ActiveExchange) => void;
  failExchange: (conn: PooledConn, ex: ActiveExchange, err: unknown) => void;
  finishSuccess: (conn: PooledConn, ex: ActiveExchange, reuse: boolean) => void;
  createResponse: (
    conn: PooledConn,
    ex: ActiveExchange,
    body: BodyInit | null,
    status: number,
    headers: Headers | Record<string, string>,
  ) => Response | null;
}) {
  const emitBodyChunk = (conn: PooledConn, ex: ActiveExchange, chunk: Uint8Array) => {
    if (chunk.byteLength === 0 || ex.finished) return;
    if (ex.zlibInput) {
      if (ex.zlibInput.destroyed) {
        cancelActiveExchange(conn, ex);
        return;
      }
      if (!ex.zlibInput.write(chunk)) pauseSocket(conn);
    } else if (ex.streamController) {
      try {
        ex.streamController.enqueue(chunk);
        if (ex.streamController.desiredSize !== null && ex.streamController.desiredSize <= 0) {
          pauseSocket(conn);
        }
      } catch {
        cancelActiveExchange(conn, ex);
      }
    }
  };

  const closeBodySink = (ex: ActiveExchange) => {
    if (ex.zlibInput) {
      const input = ex.zlibInput;
      ex.zlibInput = null;
      if (!input.destroyed) input.end();
    } else if (ex.streamController) {
      const ctrl = ex.streamController;
      ex.streamController = null;
      try {
        ctrl.close();
      } catch {
        void 0;
      }
    }
  };

  const feedChunked = createChunkedBodyFeeder({
    emitBodyChunk,
    closeBodySink,
    failExchange,
    finishSuccess,
  });

  const resolveNonFast = (ex: ActiveExchange, res: Response) => {
    if (ex.fastMode && ex.resolveFast) {
      ex.resolveFast({ fast: false, response: res });
    } else {
      ex.resolve(res);
    }
  };

  const resolveFastBuffered = (
    conn: PooledConn,
    ex: ActiveExchange,
    body: Uint8Array,
    extra: boolean,
  ) => {
    if (ex.fastMode && ex.resolveFast) {
      ex.settledHeader = true;
      finishSuccess(conn, ex, !extra);
      ex.resolveFast({
        fast: true,
        status: ex.status,
        contentType: ex.contentType,
        headers: ex.headers,
        body,
      });
      return;
    }
    const res = createResponse(conn, ex, body as BodyInit, ex.status, ex.headers);
    if (!res) return;
    ex.settledHeader = true;
    finishSuccess(conn, ex, !extra);
    ex.resolve(res);
  };

  const feedBody = (conn: PooledConn, ex: ActiveExchange, data: Buffer) => {
    if (ex.finished || data.byteLength === 0) return;
    if (ex.bufferedChunks !== null) {
      const take = Math.min(data.byteLength, ex.bodyRemaining);
      const copy = Buffer.from(data.subarray(0, take));
      ex.bufferedChunks.push(copy);
      ex.bufferedTotal += take;
      ex.bodyRemaining -= take;
      if (ex.bodyRemaining === 0) {
        const extra = data.byteLength > take;
        const body =
          ex.bufferedChunks.length === 1
            ? ex.bufferedChunks[0]!
            : Buffer.concat(ex.bufferedChunks, ex.bufferedTotal);
        ex.bufferedChunks = null;
        resolveFastBuffered(conn, ex, body, extra);
      }
      return;
    }
    if (ex.isChunked) {
      feedChunked(conn, ex, data);
      return;
    }
    if (ex.contentLength >= 0) {
      const take = Math.min(data.byteLength, ex.bodyRemaining);
      if (take > 0) {
        emitBodyChunk(conn, ex, Buffer.from(data.subarray(0, take)));
        if (ex.finished) return;
        ex.bodyRemaining -= take;
      }
      if (ex.bodyRemaining === 0) {
        const extra = data.byteLength > take;
        closeBodySink(ex);
        finishSuccess(conn, ex, !extra);
      }
      return;
    }
    emitBodyChunk(conn, ex, Buffer.from(data));
  };

  const readFinalResponseHeaders = (
    conn: PooledConn,
    ex: ActiveExchange,
    buf: Buffer,
    sep: number,
  ): { parsed: ParsedHeadersBlock; rest: Buffer } | null => {
    let curBuf = buf;
    let curSep = sep;
    while (true) {
      if (curSep > MAX_HEADER_BYTES) {
        failExchange(
          conn,
          ex,
          new GatewayError(502, "invalid_upstream", "Upstream response headers too large"),
        );
        return null;
      }
      let parsed: ParsedHeadersBlock;
      try {
        parsed = parseHeadersBlock(curBuf.subarray(0, curSep).toString("latin1"));
      } catch (err) {
        failExchange(conn, ex, err);
        return null;
      }
      const rest = curBuf.subarray(curSep + 4);
      if (parsed.status === 101) {
        failExchange(
          conn,
          ex,
          new GatewayError(502, "unsupported_upstream_upgrade", "Upstream upgrade is unsupported"),
        );
        return null;
      }
      if (parsed.status >= 100 && parsed.status < 200) {
        if (++ex.informationalCount > MAX_INFORMATIONAL) {
          failExchange(
            conn,
            ex,
            new GatewayError(502, "invalid_upstream", "Too many upstream 1xx responses"),
          );
          return null;
        }
        if (rest.byteLength === 0) return null;
        const nextSep = rest.indexOf(HEADER_END);
        if (nextSep === -1) {
          if (rest.byteLength > MAX_HEADER_BYTES) {
            failExchange(
              conn,
              ex,
              new GatewayError(502, "invalid_upstream", "Upstream response headers too large"),
            );
            return null;
          }
          ex.headerBuf = Buffer.from(rest);
          return null;
        }
        curBuf = rest;
        curSep = nextSep;
        continue;
      }
      return { parsed, rest };
    }
  };

  const handleBodilessResponse = (
    conn: PooledConn,
    ex: ActiveExchange,
    parsed: ParsedHeadersBlock,
    rest: Buffer,
  ) => {
    const res = createResponse(conn, ex, null, parsed.status, parsed.headers);
    if (!res) return;
    ex.settledHeader = true;
    finishSuccess(conn, ex, rest.byteLength === 0);
    resolveNonFast(ex, res);
  };

  const tryStartFastBufferedResponse = (
    conn: PooledConn,
    ex: ActiveExchange,
    parsed: ParsedHeadersBlock,
    encodings: readonly string[],
    isChunked: boolean,
    contentLen: number,
    rest: Buffer,
  ): boolean => {
    if (encodings.length !== 0) return false;
    const isSse = SSE_CONTENT_TYPE_PATTERN.test(parsed.contentType);
    if (isSse) {
      if (!ex.fastMode || !ex.resolveFast) return false;
      if (
        !isChunked &&
        contentLen >= 0 &&
        contentLen <= FAST_BUFFER_MAX &&
        rest.byteLength >= contentLen
      ) {
        const body =
          contentLen === 0 ? new Uint8Array(0) : Buffer.from(rest.subarray(0, contentLen));
        resolveFastBuffered(conn, ex, body, rest.byteLength > contentLen);
        return true;
      }
      if (isChunked && rest.byteLength >= 5 && rest.byteLength <= FAST_BUFFER_MAX) {
        const decoded = tryDecodeCompleteChunked(rest, FAST_BUFFER_MAX);
        if (decoded) {
          resolveFastBuffered(conn, ex, decoded.body, decoded.extra);
          return true;
        }
      }
      return false;
    }
    if (isChunked || contentLen < 0 || contentLen > FAST_BUFFER_MAX) return false;
    if (contentLen === 0) {
      resolveFastBuffered(conn, ex, new Uint8Array(0), rest.byteLength !== 0);
      return true;
    }
    if (rest.byteLength >= contentLen) {
      const copy = Buffer.from(rest.subarray(0, contentLen));
      resolveFastBuffered(conn, ex, copy, rest.byteLength > contentLen);
      return true;
    }
    ex.bufferedChunks = [];
    ex.bufferedTotal = 0;
    if (rest.byteLength > 0) feedBody(conn, ex, rest);
    return true;
  };

  const startDecompressedResponse = (
    conn: PooledConn,
    ex: ActiveExchange,
    parsed: ParsedHeadersBlock,
    encodings: readonly string[],
    isChunked: boolean,
    contentLen: number,
    rest: Buffer,
  ) => {
    let outputHeaders: Headers;
    try {
      outputHeaders =
        parsed.headers instanceof Headers ? parsed.headers : new Headers(parsed.headers);
    } catch (err) {
      failExchange(conn, ex, err);
      return;
    }
    outputHeaders.delete("content-encoding");
    outputHeaders.delete("content-length");
    if (!isChunked && contentLen === 0) {
      const empty = new Uint8Array(0);
      const res = createResponse(conn, ex, empty as BodyInit, parsed.status, outputHeaders);
      if (!res) return;
      ex.settledHeader = true;
      finishSuccess(conn, ex, rest.byteLength === 0);
      resolveNonFast(ex, res);
      return;
    }
    const input = new PassThrough();
    const streams = createDecompressionChain(encodings);
    const tail = streams.at(-1)!;
    const webBody = Readable.toWeb(tail, {
      strategy: { highWaterMark: 16384, size: (chunk: Uint8Array) => chunk.byteLength },
    }) as unknown as ReadableStream<Uint8Array>;
    const res = createResponse(conn, ex, webBody, parsed.status, outputHeaders);
    if (!res) {
      input.destroy();
      for (const s of streams) s.destroy();
      return;
    }
    ex.zlibInput = input;
    ex.settledHeader = true;
    pipeline([input, ...streams], (err) => {
      if (err && !ex.finished && ex.zlibInput === input) {
        cancelActiveExchange(conn, ex);
      }
    });
    input.on("drain", () => {
      if (!ex.finished && ex.zlibInput === input) resumeSocket(conn);
    });
    input.once("close", () => {
      if (!ex.finished && ex.zlibInput === input) {
        cancelActiveExchange(conn, ex);
      }
    });
    if (rest.byteLength > 0) {
      feedBody(conn, ex, rest);
    }
    resolveNonFast(ex, res);
  };

  const startStreamingResponse = (
    conn: PooledConn,
    ex: ActiveExchange,
    parsed: ParsedHeadersBlock,
    isChunked: boolean,
    contentLen: number,
    rest: Buffer,
  ) => {
    if (!isChunked && contentLen < 0) ex.connectionClose = true;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          ex.streamController = controller;
        },
        pull(controller) {
          if (ex.finished) {
            if (ex.pendingStreamFailure && controller.desiredSize === STREAM_HIGH_WATER_BYTES) {
              controller.error(ex.pendingStreamFailure.error);
            }
          } else if (conn.exchange === ex) resumeSocket(conn);
        },
        cancel() {
          cancelActiveExchange(conn, ex);
        },
      },
      {
        highWaterMark: STREAM_HIGH_WATER_BYTES,
        size: (chunk) => chunk?.byteLength ?? 0,
      },
    );
    const res = createResponse(conn, ex, stream, parsed.status, parsed.headers);
    if (!res) return;
    ex.settledHeader = true;
    if (!isChunked && contentLen === 0) {
      closeBodySink(ex);
      finishSuccess(conn, ex, rest.byteLength === 0);
    } else if (rest.byteLength > 0) {
      feedBody(conn, ex, rest);
    }
    resolveNonFast(ex, res);
  };

  const handleHeadersComplete = (
    conn: PooledConn,
    ex: ActiveExchange,
    buf: Buffer,
    sep: number,
  ) => {
    const headerResult = readFinalResponseHeaders(conn, ex, buf, sep);
    if (!headerResult) return;
    const { parsed, rest } = headerResult;

    markUpstream(ex.timing, "response_headers");
    ex.status = parsed.status;
    ex.contentType = parsed.contentType;
    ex.headers = parsed.headers;
    ex.connectionClose = parsed.connectionClose;
    const isChunked = parsed.transferEncoding !== null;
    const contentLen =
      !isChunked && parsed.contentLengthStr !== null ? Number(parsed.contentLengthStr) : -1;
    ex.isChunked = isChunked;
    ex.contentLength = contentLen;
    ex.bodyRemaining = contentLen;

    if (
      parsed.status === 204 ||
      parsed.status === 205 ||
      parsed.status === 304 ||
      ex.method === "HEAD"
    ) {
      handleBodilessResponse(conn, ex, parsed, rest);
      return;
    }

    let encodings: string[];
    try {
      encodings = parseContentEncodings(parsed.contentEncoding);
    } catch (err) {
      failExchange(conn, ex, err);
      return;
    }

    if (tryStartFastBufferedResponse(conn, ex, parsed, encodings, isChunked, contentLen, rest)) {
      return;
    }

    if (canDecompressEncodings(encodings)) {
      startDecompressedResponse(conn, ex, parsed, encodings, isChunked, contentLen, rest);
      return;
    }

    startStreamingResponse(conn, ex, parsed, isChunked, contentLen, rest);
  };

  return { handleHeadersComplete, feedBody, closeBodySink };
}
