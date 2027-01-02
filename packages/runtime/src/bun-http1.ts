import type { FastUpstreamResult } from "@gateway/contracts";
import {
  buildRequestBuffer,
  createActiveExchange,
  createPooledConn,
  notDispatched,
  poolOrigin,
  preDispatchTimeout,
  type Http1ExchangeOptions,
  type Http1Target,
  type OutboundReservation,
  type PooledConn,
} from "./bun-http1-codec.ts";
import { createHttp1ExchangeHandlers } from "./bun-http1-exchange.ts";
import { inspectConnTimeoutStage, startHappyEyeballs } from "./bun-http1-happy-eyeballs.ts";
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
      fallbackTargets,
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
    const raceTargets: readonly Http1Target[] = fallbackTargets?.length
      ? [{ hostname, port }, ...fallbackTargets]
      : [];
    return new Promise<T>((resolve, reject) => {
      const ex = createActiveExchange(
        options,
        fastMode,
        resolve as (res: Response) => void,
        fastMode ? (resolve as (res: FastUpstreamResult) => void) : undefined,
        reject,
      );

      if (built.upload) ex.upload = built.upload;
      const taken = outbound?.take();
      if (outbound && !taken) {
        releaseSlot();
        reject(notDispatched());
        return;
      }
      let reused: PooledConn | null =
        taken?.idle && !taken.idle.closed ? taken.idle : popIdle(origin);
      if (!reused && fallbackTargets?.length) {
        for (let i = 0; i < fallbackTargets.length; i++) {
          const fallback = fallbackTargets[i]!;
          const candidate = popIdle(poolOrigin(fallback.hostname, fallback.port, tls));
          if (candidate) {
            reused = candidate;
            break;
          }
        }
      }
      const useHappyEyeballs = !reused && raceTargets.length > 1;
      let conn: PooledConn =
        reused ?? createPooledConn(origin, isTls, isTls ? tls.serverName || hostname : "");
      if (reused || !useHappyEyeballs) {
        conn.exchange = ex;
        if (!reused) trackConn(conn);
      }
      let initialDial: DialPermit | undefined = reused ? undefined : (taken?.dial ?? undefined);
      const releaseInitialDial = () => {
        if (!initialDial) return;
        const permit = initialDial;
        initialDial = undefined;
        permit.release();
      };
      if (reused) taken?.dial?.release();
      if (initialDial && !useHappyEyeballs) {
        const release = ex.releaseSlot;
        ex.releaseSlot = () => {
          releaseInitialDial();
          release();
        };
      }

      const triggerAbort = (reason: unknown) => {
        releaseInitialDial();
        ex.cancelRace?.();
        const err = !ex.canHaveDispatched
          ? notDispatched("Upstream request cancelled before obtaining a connection")
          : (reason ?? new Error("Upstream request aborted"));
        failExchange(conn, ex, err, "cancel");
      };
      if (onCancelRegister) {
        const detach = onCancelRegister(triggerAbort);
        if (ex.finished) {
          detach();
          return;
        }
        ex.cancelDetach = detach;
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
        releaseInitialDial();
        const err = expired
          ? preDispatchTimeout("connect")
          : notDispatched("Upstream transport closed before dispatch");
        if (reused) {
          conn.exchange = null;
          cleanupExchange(ex);
          returnToIdle(conn);
          ex.finished = true;
          ex.settledHeader = true;
          reject(err);
        } else {
          failExchange(conn, ex, err);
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

      if (useHappyEyeballs) {
        const handedDial = initialDial;
        initialDial = undefined;
        const race = startHappyEyeballs({
          targets: raceTargets,
          ex,
          tls,
          reqBytes,
          initialDial: handedDial,
          timing,
          isClosed,
          trackConn,
          destroyConn,
          returnToIdle,
          reserve,
          socketHandlers,
          dispatchAfterReady,
          failExchange,
          onWinner: (winnerConn) => {
            conn = winnerConn;
          },
        });
        if (dispatchDeadline !== undefined && !ex.finished && !ex.canHaveDispatched) {
          ex.dispatchTimer = setTimeout(
            () => {
              if (ex.finished || ex.canHaveDispatched) return;
              const err = race.getTimeoutError();
              ex.cancelRace?.();
              failExchange(conn, ex, err);
            },
            Math.max(0, dispatchDeadline - performance.now()),
          );
        }
        return;
      }

      if (dispatchDeadline !== undefined) {
        ex.dispatchTimer = setTimeout(
          () => {
            if (ex.finished || ex.canHaveDispatched) return;
            const stage = inspectConnTimeoutStage(conn, ex.dialWaiting);
            failExchange(conn, ex, preDispatchTimeout(stage));
          },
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
          failExchange(conn, ex, notDispatched("Upstream dial cancelled before dispatch"));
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
      const dial = initialDial;
      if (dial) {
        initialDial = undefined;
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
          dispatchAfterReady(conn, true);
        } else {
          waitForConnection();
        }
      };
      function waitForConnection() {
        try {
          ex.dialWaiting = true;
          markUpstream(timing, "wait_start");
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
      closeAll((conn, ex, err) => failExchange(conn, ex, err, "cancel"));
    },
  };
}
