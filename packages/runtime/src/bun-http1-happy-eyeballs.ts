import { UpstreamPreDispatchError, type UpstreamTimingObserver } from "@gateway/contracts";
import {
  canTryAnotherAddress,
  createPooledConn,
  notDispatched,
  poolOrigin,
  preDispatchTimeout,
  type ActiveExchange,
  type Http1Target,
  type OutboundReservation,
  type PooledConn,
  type PreDispatchTimeoutStage,
} from "./bun-http1-codec.ts";
import { connectionFailure } from "./bun-http1-pool-state.ts";
import { DEFAULT_DIAL_QUEUE_WAIT_MS, type DialPermit } from "./dial-scheduler.ts";
import { markUpstream } from "./transport-timing.ts";

export const HAPPY_EYEBALLS_DELAY_MS = 300;
export const HAPPY_EYEBALLS_MAX_CONCURRENT_DIALS = 2;
const MIN_STAGGER_MS = 25;

type DialAttempt = {
  readonly target: Http1Target;
  conn: PooledConn;
  dialWaiting: boolean;
  dialAbort: AbortController | undefined;
  permit: DialPermit | undefined;
  settled: boolean;
};

const STAGE_RANK: Record<PreDispatchTimeoutStage, number> = {
  connect: 0,
  wait: 1,
  tcp: 2,
  tls: 3,
};

function preferTimeoutStage(
  current: PreDispatchTimeoutStage | undefined,
  candidate: PreDispatchTimeoutStage,
): PreDispatchTimeoutStage {
  if (!current) return candidate;
  return STAGE_RANK[candidate] > STAGE_RANK[current] ? candidate : current;
}

export function inspectConnTimeoutStage(
  conn: PooledConn,
  dialWaiting: boolean,
): PreDispatchTimeoutStage {
  if (dialWaiting) return "wait";
  if (!conn.socket) return "tcp";
  if (conn.isTls && !conn.connected) return "tls";
  return "connect";
}

export type HappyEyeballsHandle = {
  getTimeoutError(): UpstreamPreDispatchError;
};

export function startHappyEyeballs(params: {
  readonly targets: readonly Http1Target[];
  readonly ex: ActiveExchange;
  readonly tls: { serverName?: string; rejectUnauthorized: true } | undefined;
  readonly reqBytes: number;
  readonly initialDial: DialPermit | undefined;
  readonly timing: UpstreamTimingObserver | undefined;
  readonly isClosed: () => boolean;
  readonly trackConn: (conn: PooledConn) => void;
  readonly destroyConn: (conn: PooledConn) => void;
  readonly returnToIdle: (conn: PooledConn) => void;
  readonly reserve: (
    host: string,
    port: number,
    tls: { serverName?: string } | undefined,
    bytes: number,
    signal?: AbortSignal | null,
    deadline?: number,
  ) => OutboundReservation | Promise<OutboundReservation>;
  readonly socketHandlers: Bun.SocketHandler<PooledConn>;
  readonly dispatchAfterReady: (conn: PooledConn, reused?: boolean) => void;
  readonly failExchange: (conn: PooledConn, ex: ActiveExchange, err: unknown) => void;
  readonly onWinner: (conn: PooledConn) => void;
}): HappyEyeballsHandle {
  const {
    targets,
    ex,
    tls,
    reqBytes,
    timing,
    isClosed,
    trackConn,
    destroyConn,
    returnToIdle,
    reserve,
    socketHandlers,
    dispatchAfterReady,
    failExchange,
    onWinner,
  } = params;
  const isTls = tls !== undefined;
  const dispatchDeadline = ex.dispatchDeadline;
  const active: DialAttempt[] = [];
  let nextIndex = 0;
  let initialDial = params.initialDial;
  let winner: PooledConn | null = null;
  let staggerTimer: ReturnType<typeof setTimeout> | undefined;
  let lastTimeoutStage: PreDispatchTimeoutStage | undefined;

  const isExpired = () => dispatchDeadline !== undefined && !(performance.now() < dispatchDeadline);

  const clearStagger = () => {
    if (staggerTimer !== undefined) {
      clearTimeout(staggerTimer);
      staggerTimer = undefined;
    }
  };

  const destroyAttempt = (attempt: DialAttempt) => {
    attempt.settled = true;
    const idx = active.indexOf(attempt);
    if (idx !== -1) active.splice(idx, 1);
    attempt.dialWaiting = false;
    attempt.dialAbort?.abort();
    attempt.dialAbort = undefined;
    if (attempt.permit) {
      const permit = attempt.permit;
      attempt.permit = undefined;
      permit.release();
    }
    if (attempt.conn.exchange === ex) attempt.conn.exchange = null;
    destroyConn(attempt.conn);
  };

  const cancelRace = () => {
    clearStagger();
    ex.onAttemptReady = undefined;
    ex.onAttemptFail = undefined;
    ex.cancelRace = undefined;
    if (initialDial) {
      const permit = initialDial;
      initialDial = undefined;
      permit.release();
    }
    for (const attempt of active.splice(0)) {
      destroyAttempt(attempt);
    }
  };

  const getTimeoutError = (): UpstreamPreDispatchError => {
    let stage = lastTimeoutStage;
    for (const attempt of active) {
      stage = preferTimeoutStage(stage, inspectConnTimeoutStage(attempt.conn, attempt.dialWaiting));
    }
    return preDispatchTimeout(stage ?? "connect");
  };

  const startDialOnAttempt = (attempt: DialAttempt, permit: DialPermit) => {
    attempt.dialAbort = undefined;
    attempt.dialWaiting = false;
    attempt.permit = undefined;
    if (attempt.settled || ex.finished || winner !== null) {
      permit.release();
      return;
    }
    const finished = permit.start();
    if (!finished) {
      permit.release();
      failExchange(attempt.conn, ex, notDispatched("Upstream dial cancelled before dispatch"));
      return;
    }
    markUpstream(timing, "dial_start");
    attempt.conn.finishDial = () => {
      attempt.conn.finishDial = undefined;
      finished();
    };
    const onError = (error: unknown) => {
      attempt.conn.finishDial?.();
      if (attempt.settled) return;
      failExchange(
        attempt.conn,
        ex,
        ex.canHaveDispatched ? error : connectionFailure(isTls, error),
      );
    };
    try {
      void Bun.connect<PooledConn>({
        hostname: attempt.target.hostname,
        port: attempt.target.port,
        ...(isTls ? { tls: { rejectUnauthorized: true, serverName: tls.serverName ?? "" } } : {}),
        data: attempt.conn,
        socket: socketHandlers,
      }).catch(onError);
    } catch (error) {
      onError(error);
    }
  };

  const launchNext = () => {
    if (ex.finished || winner !== null || nextIndex >= targets.length) return;
    const index = nextIndex++;
    const target = targets[index]!;
    const origin = poolOrigin(target.hostname, target.port, tls);
    const conn = createPooledConn(origin, isTls, isTls ? tls.serverName || target.hostname : "");
    conn.exchange = ex;
    trackConn(conn);
    const attempt: DialAttempt = {
      target,
      conn,
      dialWaiting: false,
      dialAbort: undefined,
      permit: undefined,
      settled: false,
    };
    active.push(attempt);

    if (index === 0 && initialDial) {
      const permit = initialDial;
      initialDial = undefined;
      attempt.permit = permit;
      startDialOnAttempt(attempt, permit);
      return;
    }

    const onWaitFailure = (error: unknown) => {
      attempt.dialWaiting = false;
      if (attempt.settled) return;
      failExchange(attempt.conn, ex, error);
    };

    const useReservation = (ticket: OutboundReservation) => {
      attempt.dialWaiting = false;
      if (attempt.settled || ex.finished || winner !== null) {
        ticket.release();
        return;
      }
      const acquired = ticket.take();
      if (!acquired) {
        onWaitFailure(notDispatched());
        return;
      }
      if (acquired.dial) {
        attempt.permit = acquired.dial;
        startDialOnAttempt(attempt, acquired.dial);
        return;
      }
      if (acquired.idle && !acquired.idle.closed) {
        const oldConn = attempt.conn;
        oldConn.exchange = null;
        destroyConn(oldConn);
        attempt.conn = acquired.idle;
        acquired.idle.exchange = ex;
        markUpstream(timing, "connection_reused");
        dispatchAfterReady(acquired.idle, true);
        return;
      }
      waitForConnection();
    };

    const waitForConnection = () => {
      if (attempt.settled || ex.finished || winner !== null) return;
      attempt.dialAbort = new AbortController();
      attempt.dialWaiting = true;
      try {
        const ticket = reserve(
          target.hostname,
          target.port,
          tls,
          reqBytes,
          attempt.dialAbort.signal,
          dispatchDeadline,
        );
        if (ticket instanceof Promise) void ticket.then(useReservation, onWaitFailure);
        else useReservation(ticket);
      } catch (error) {
        onWaitFailure(error);
      }
    };

    waitForConnection();
  };

  const scheduleNext = () => {
    clearStagger();
    if (ex.finished || winner !== null || nextIndex >= targets.length) return;
    const now = performance.now();
    const remaining =
      dispatchDeadline !== undefined ? dispatchDeadline - now : DEFAULT_DIAL_QUEUE_WAIT_MS;
    if (remaining <= 0) return;

    if (active.length < HAPPY_EYEBALLS_MAX_CONCURRENT_DIALS) {
      const delay = Math.min(
        HAPPY_EYEBALLS_DELAY_MS,
        Math.max(MIN_STAGGER_MS, Math.floor(remaining / 4)),
      );
      staggerTimer = setTimeout(() => {
        staggerTimer = undefined;
        if (ex.finished || winner !== null || nextIndex >= targets.length || isExpired()) return;
        launchNext();
        scheduleNext();
      }, delay);
      staggerTimer.unref?.();
      return;
    }

    const untried = targets.length - nextIndex;
    const delay = Math.max(MIN_STAGGER_MS, Math.floor(remaining / (untried + 1)));
    staggerTimer = setTimeout(() => {
      staggerTimer = undefined;
      if (ex.finished || winner !== null || nextIndex >= targets.length || isExpired()) return;
      if (active.length >= HAPPY_EYEBALLS_MAX_CONCURRENT_DIALS) {
        const oldest = active[0];
        if (oldest) {
          lastTimeoutStage = preferTimeoutStage(
            lastTimeoutStage,
            inspectConnTimeoutStage(oldest.conn, oldest.dialWaiting),
          );
          destroyAttempt(oldest);
        }
      }
      launchNext();
      scheduleNext();
    }, delay);
    staggerTimer.unref?.();
  };

  ex.cancelRace = cancelRace;

  ex.onAttemptReady = (readyConn: PooledConn): boolean => {
    if (ex.finished || winner !== null || ex.canHaveDispatched) {
      if (readyConn.exchange === ex) readyConn.exchange = null;
      returnToIdle(readyConn);
      return false;
    }
    winner = readyConn;
    onWinner(readyConn);
    clearStagger();
    ex.onAttemptReady = undefined;
    ex.onAttemptFail = undefined;
    ex.cancelRace = undefined;
    if (initialDial) {
      const permit = initialDial;
      initialDial = undefined;
      permit.release();
    }
    for (const attempt of active.splice(0)) {
      if (attempt.conn !== readyConn) {
        destroyAttempt(attempt);
      }
    }
    return true;
  };

  ex.onAttemptFail = (failedConn: PooledConn, err: unknown): boolean => {
    const attempt = active.find((entry) => entry.conn === failedConn);
    if (!attempt) {
      return true;
    }
    destroyAttempt(attempt);

    if (
      err instanceof UpstreamPreDispatchError &&
      err.code === "upstream_capacity" &&
      active.length > 0
    ) {
      scheduleNext();
      return true;
    }

    if (!canTryAnotherAddress(err)) {
      cancelRace();
      return false;
    }

    if (nextIndex < targets.length && !isClosed() && !isExpired()) {
      launchNext();
      scheduleNext();
      return true;
    }

    if (active.length > 0) {
      scheduleNext();
      return true;
    }

    cancelRace();
    return false;
  };

  launchNext();
  scheduleNext();

  return { getTimeoutError };
}
