import {
  SSE_CONTENT_TYPE_PATTERN,
  STREAM_HIGH_WATER_BYTES,
  type ActiveExchange,
  type PooledConn,
} from "./bun-http1-codec.ts";
import { markUpstream } from "./transport-timing.ts";

export function createHttp1ExchangeHandlers({
  returnToIdle,
  destroyConn,
}: {
  returnToIdle: (conn: PooledConn) => void;
  destroyConn: (conn: PooledConn) => void;
}) {
  const stopDialWait = (ex: ActiveExchange) => {
    if (!ex.dialWaiting) return;
    ex.dialWaiting = false;
    markUpstream(ex.timing, "wait_end");
  };

  const cleanupExchange = (ex: ActiveExchange) => {
    stopDialWait(ex);
    ex.dialAbort?.abort();
    ex.dialAbort = undefined;
    ex.pendingWrite = null;
    if (ex.upload) ex.upload = undefined;
    ex.pendingWriteBytes = 0;
    if (ex.dispatchTimer) {
      clearTimeout(ex.dispatchTimer);
      ex.dispatchTimer = undefined;
    }
    if (ex.abortHandler) {
      ex.signal?.removeEventListener("abort", ex.abortHandler);
      ex.abortHandler = undefined;
    }
    if (ex.cancelDetach) {
      ex.cancelDetach();
      ex.cancelDetach = undefined;
    }
    if (!ex.slotReleased) {
      ex.slotReleased = true;
      ex.releaseSlot();
    }
  };

  const finishSuccess = (conn: PooledConn, ex: ActiveExchange, reuse: boolean) => {
    if (ex.finished) return;
    ex.finished = true;
    conn.exchange = null;
    cleanupExchange(ex);
    if (reuse && !ex.connectionClose && !conn.closed && conn.writeBuf === null) returnToIdle(conn);
    else destroyConn(conn);
  };

  const failExchange = (
    conn: PooledConn,
    ex: ActiveExchange,
    err: unknown,
    mode: "remote" | "cancel" = "remote",
  ) => {
    if (ex.finished) return;
    if (!ex.canHaveDispatched && ex.onAttemptFail?.(conn, err)) return;
    ex.cancelRace?.();
    ex.finished = true;
    conn.exchange = null;
    cleanupExchange(ex);
    destroyConn(conn);
    if (!ex.settledHeader) {
      ex.settledHeader = true;
      ex.reject(err);
      return;
    }
    if (ex.zlibInput) {
      const input = ex.zlibInput;
      ex.zlibInput = null;
      if (!input.destroyed) {
        input.destroy(err instanceof Error ? err : new Error("Upstream stream failed"));
      }
      return;
    }
    if (ex.streamController) {
      const ctrl = ex.streamController;
      ex.streamController = null;
      if (
        mode === "remote" &&
        ctrl.desiredSize !== null &&
        ctrl.desiredSize < STREAM_HIGH_WATER_BYTES &&
        SSE_CONTENT_TYPE_PATTERN.test(ex.contentType)
      ) {
        ex.pendingStreamFailure = { error: err };
        return;
      }
      try {
        ctrl.error(err);
      } catch {
        void 0;
      }
      return;
    }
    ex.reject(err);
  };

  const cancelActiveExchange = (conn: PooledConn, ex: ActiveExchange) => {
    if (ex.finished) return;
    ex.finished = true;
    conn.exchange = null;
    ex.zlibInput = null;
    ex.streamController = null;
    cleanupExchange(ex);
    destroyConn(conn);
  };

  const createResponse = (
    conn: PooledConn,
    ex: ActiveExchange,
    body: BodyInit | null,
    status: number,
    headers: Headers | Record<string, string>,
  ): Response | null => {
    try {
      return new Response(body, { status, headers });
    } catch (err) {
      failExchange(conn, ex, err);
      return null;
    }
  };

  const flushWrite = (conn: PooledConn) => {
    const sock = conn.socket;
    if (!sock || !conn.writeBuf) return;
    const ex = conn.exchange;
    try {
      if (typeof conn.writeBuf === "string") {
        const written = sock.write(conn.writeBuf);
        if (written < 0) throw new Error("Upstream socket write failed");
        if (written >= conn.writeBytes) {
          conn.writeBuf = null;
        } else {
          conn.writeBuf = Buffer.from(conn.writeBuf, "utf8");
          conn.writeOffset = written;
          if (written === 0) return;
        }
      }
      while (conn.writeBuf) {
        while (conn.writeOffset < conn.writeBuf.byteLength) {
          const slice =
            conn.writeOffset === 0 ? conn.writeBuf : conn.writeBuf.subarray(conn.writeOffset);
          const written = sock.write(slice);
          if (written < 0) throw new Error("Upstream socket write failed");
          if (written === 0) return;
          conn.writeOffset += written;
        }
        const next = ex?.upload?.next();
        conn.writeBuf = next && !next.done ? next.value : null;
        conn.writeOffset = 0;
      }
    } catch (err) {
      if (ex && !ex.finished) failExchange(conn, ex, err);
      else destroyConn(conn);
      return;
    }
    if (ex?.upload) ex.upload = undefined;
    conn.writeBytes = 0;
    markUpstream(ex?.timing, "request_written");
  };

  return {
    stopDialWait,
    cleanupExchange,
    finishSuccess,
    failExchange,
    cancelActiveExchange,
    createResponse,
    flushWrite,
  };
}
