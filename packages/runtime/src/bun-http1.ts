import type { FastUpstreamResult } from "@gateway/contracts";
import {
  buildRequestBuffer,
  createActiveExchange,
  createPooledConn,
  notDispatched,
  poolOrigin,
  type Http1ExchangeOptions,
  type OutboundReservation,
  type PooledConn,
} from "./bun-http1-codec.ts";
import { createHttp1ExchangeHandlers } from "./bun-http1-exchange.ts";
import { connectionFailure, createBunHttp1PoolState } from "./bun-http1-pool-state.ts";
import { createHttp1ResponseHandler } from "./bun-http1-response.ts";
import { createBunHttp1SocketHandlers } from "./bun-http1-sockets.ts";
import type { DialPermit, createDialScheduler } from "./dial-scheduler.ts";
import { markUpstream } from "./transport-timing.ts";

export { connectionFailure, type Http1ExchangeOptions };

export function createBunHttp1Pool(
  maxIdle: number,
  dialScheduler: ReturnType<typeof createDialScheduler>,
) {
  const poolState = createBunHttp1PoolState(maxIdle, dialScheduler);
  const {
    isClosed,
    trackConn,
    destroyConn,
    returnToIdle,
    popIdle,
    tryReserveIdle,
    reserve,
    closeAll,
  } = poolState;

  const {
    stopDialWait,
    cleanupExchange,
    finishSuccess,
    failExchange,
    cancelActiveExchange,
    createResponse,
    flushWrite,
  } = createHttp1ExchangeHandlers({ returnToIdle, destroyConn });

  const { handleHeadersComplete, feedBody, closeBodySink } = createHttp1ResponseHandler({
    cancelActiveExchange,
    failExchange,
    finishSuccess,
    createResponse,
  });

  const { dispatchAfterReady, socketHandlers } = createBunHttp1SocketHandlers({
    isClosed,
    destroyConn,
    returnToIdle,
    failExchange,
    finishSuccess,
    flushWrite,
    handleHeadersComplete,
    feedBody,
    closeBodySink,
  });

  function sendExchange<T>(options: Http1ExchangeOptions, fastMode: boolean): Promise<T> {
    const {
      hostname,
      port,
      path,
      method,
      headers,
      body,
      signal,
      dispatchDeadline,
      releaseSlot,
      tls,
      headersValidated = false,
      onCancelRegister,
      outbound,
      timing,
    } = options;
    const built = buildRequestBuffer(method, path, headers, body, headersValidated);
    const reqBuf = built.payload;
    const reqBytes = built.byteLength;
    const isTls = tls !== undefined;
    const origin = poolOrigin(hostname, port, tls);
    return new Promise<T>((resolve, reject) => {
      const ex = createActiveExchange(
        options,
        fastMode,
        resolve as (res: Response) => void,
        fastMode ? (resolve as (res: FastUpstreamResult) => void) : undefined,
        reject,
      );

      const taken = outbound?.take();
      if (outbound && !taken) {
        releaseSlot();
        reject(notDispatched());
        return;
      }
      const reused = taken?.idle && !taken.idle.closed ? taken.idle : popIdle(origin);
      let conn: PooledConn =
        reused ?? createPooledConn(origin, isTls, isTls ? tls.serverName || hostname : "");
      conn.exchange = ex;
      if (!reused) trackConn(conn);
      if (reused) taken?.dial?.release();
      const dial = taken?.dial;
      if (dial && !reused) {
        const release = ex.releaseSlot;
        ex.releaseSlot = () => {
          dial.release();
          release();
        };
      }

      const triggerAbort = (reason: unknown) => {
        const err = !ex.canHaveDispatched
          ? notDispatched()
          : (reason ?? new Error("Upstream request aborted"));
        failExchange(conn, ex, err);
      };
      if (onCancelRegister) {
        ex.cancelDetach = onCancelRegister(triggerAbort);
        if (ex.finished) return;
      }
      if (signal) {
        const onAbort = () => triggerAbort(signal.reason);
        ex.abortHandler = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }

      const expired = dispatchDeadline !== undefined && !(performance.now() < dispatchDeadline);
      if (isClosed() || expired) {
        if (reused) {
          conn.exchange = null;
          cleanupExchange(ex);
          returnToIdle(conn);
          ex.finished = true;
          ex.settledHeader = true;
          reject(notDispatched());
        } else {
          failExchange(conn, ex, notDispatched());
        }
        return;
      }

      if (reused) {
        ex.canHaveDispatched = true;
        markUpstream(timing, "connection_reused");
        markUpstream(timing, "connection_ready");
        conn.writeBuf = reqBuf;
        conn.writeBytes = reqBytes;
        conn.writeOffset = 0;
        flushWrite(conn);
        return;
      }

      ex.pendingWrite = reqBuf;
      ex.pendingWriteBytes = reqBytes;
      if (dispatchDeadline !== undefined) {
        ex.dispatchTimer = setTimeout(
          () => failExchange(conn, ex, notDispatched()),
          Math.max(0, dispatchDeadline - performance.now()),
        );
      }

      const startDial = (permit: DialPermit) => {
        ex.dialAbort = undefined;
        if (ex.finished) {
          permit.release();
          return;
        }
        const finished = permit.start();
        if (!finished) {
          permit.release();
          failExchange(conn, ex, notDispatched());
          return;
        }
        markUpstream(timing, "dial_start");
        conn.finishDial = () => {
          conn.finishDial = undefined;
          finished();
        };
        const onError = (error: unknown) => {
          conn.finishDial?.();
          failExchange(conn, ex, ex.canHaveDispatched ? error : connectionFailure(isTls, error));
        };
        try {
          void Bun.connect<PooledConn>({
            hostname,
            port,
            ...(isTls
              ? { tls: { rejectUnauthorized: true, serverName: tls.serverName ?? "" } }
              : {}),
            data: conn,
            socket: socketHandlers,
          }).catch(onError);
        } catch (error) {
          onError(error);
        }
      };
      if (dial) {
        startDial(dial);
        return;
      }
      ex.dialAbort = new AbortController();
      const onWaitFailure = (error: unknown) => failExchange(conn, ex, error);
      const useReservation = (ticket: OutboundReservation) => {
        stopDialWait(ex);
        if (ex.finished) {
          ticket.release();
          return;
        }
        const acquired = ticket.take()!;
        if (acquired.dial) {
          startDial(acquired.dial);
        } else if (acquired.idle && !acquired.idle.closed) {
          conn.exchange = null;
          destroyConn(conn);
          conn = acquired.idle;
          conn.exchange = ex;
          markUpstream(timing, "connection_reused");
          dispatchAfterReady(conn);
        } else {
          waitForConnection();
        }
      };
      function waitForConnection() {
        try {
          if (timing) {
            ex.dialWaiting = true;
            markUpstream(timing, "wait_start");
          }
          const ticket = reserve(
            hostname,
            port,
            tls,
            reqBytes,
            ex.dialAbort?.signal,
            dispatchDeadline,
          );
          if (ticket instanceof Promise) void ticket.then(useReservation, onWaitFailure);
          else useReservation(ticket);
        } catch (error) {
          onWaitFailure(error);
        }
      }
      waitForConnection();
    });
  }

  return {
    reserve,
    tryReserveIdle,
    send(options: Http1ExchangeOptions): Promise<Response> {
      return sendExchange<Response>(options, false);
    },
    sendFast(options: Http1ExchangeOptions): Promise<FastUpstreamResult> {
      return sendExchange<FastUpstreamResult>(options, true);
    },
    close() {
      closeAll(failExchange);
    },
  };
}
