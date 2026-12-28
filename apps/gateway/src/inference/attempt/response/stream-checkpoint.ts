import type { RequestFailure } from "../../../error-response.ts";
import { BILLING_UNAVAILABLE } from "../../failures.ts";
import type { RequestAccounting } from "../../accounting.ts";
import type { GatewayDeps, SettleSuccessInput } from "../../types.ts";

export function createStreamCheckpoints(input: {
  readonly deps: GatewayDeps;
  readonly accounting: RequestAccounting;
  readonly answer: () => SettleSuccessInput;
  readonly stop: (failure: RequestFailure) => void;
}) {
  const { deps, accounting, answer, stop } = input;
  const intervalMs = Math.min(10_000, deps.config.holdRenewIntervalMs);
  const minIntervalMs = Math.min(100, intervalMs);
  let inFlight: Promise<RequestFailure | undefined> | undefined;
  let renewTimer: ReturnType<typeof setTimeout> | undefined;
  let throttleTimer: ReturnType<typeof setTimeout> | undefined;
  let firstNotifyAtMs: number | undefined;
  let lastPersistedAtMs: number | undefined;
  let dirty = false;
  let closed = false;
  let failed: RequestFailure | undefined;

  const clearRenewTimer = (): void => {
    if (renewTimer !== undefined) {
      clearTimeout(renewTimer);
      renewTimer = undefined;
    }
  };

  const clearThrottleTimer = (): void => {
    if (throttleTimer !== undefined) {
      clearTimeout(throttleTimer);
      throttleTimer = undefined;
    }
  };

  const clearTimers = (): void => {
    clearRenewTimer();
    clearThrottleTimer();
  };

  const scheduleRenew = (): void => {
    clearRenewTimer();
    if (closed || failed) return;
    renewTimer = setTimeout(renew, intervalMs);
    renewTimer.unref();
  };

  const scheduleThrottle = (delayMs: number): void => {
    if (throttleTimer !== undefined || closed || failed) return;
    clearRenewTimer();
    throttleTimer = setTimeout(() => {
      throttleTimer = undefined;
      if (dirty && !closed && !failed && !inFlight) startDrain();
    }, delayMs);
    throttleTimer.unref();
  };

  const flushOrSchedule = (): void => {
    if (closed || failed || inFlight) return;
    if (!dirty) {
      if (throttleTimer === undefined) scheduleRenew();
      return;
    }
    const anchorMs = lastPersistedAtMs ?? firstNotifyAtMs;
    if (anchorMs === undefined) {
      startDrain();
      return;
    }
    const elapsed = Math.max(0, Date.now() - anchorMs);
    if (elapsed >= minIntervalMs) {
      startDrain();
      return;
    }
    scheduleThrottle(minIntervalMs - elapsed);
  };

  const write = async (): Promise<RequestFailure | undefined> => {
    try {
      return await accounting.checkpoint(answer());
    } catch {
      return BILLING_UNAVAILABLE;
    }
  };

  const startDrain = (): void => {
    if (inFlight || closed || failed || !dirty) return;
    let run: Promise<RequestFailure | undefined> | undefined;
    run = (async (): Promise<RequestFailure | undefined> => {
      let stopFailure: RequestFailure | undefined;
      try {
        dirty = false;
        clearTimers();
        const err = await write();
        if (err) {
          failed = err;
          stopFailure = err;
          return err;
        }
        lastPersistedAtMs = Date.now();
        return failed;
      } finally {
        if (inFlight === run) inFlight = undefined;
        if (stopFailure && !closed) {
          try {
            stop(stopFailure);
          } catch {}
        } else if (!closed && !failed) {
          flushOrSchedule();
        }
      }
    })();
    inFlight = run;
  };

  const notify = (): RequestFailure | undefined => {
    if (failed || closed) return failed;
    firstNotifyAtMs ??= Date.now();
    dirty = true;
    flushOrSchedule();
    return failed;
  };

  const renew = (): void => {
    renewTimer = undefined;
    if (closed || failed) return;
    notify();
  };

  const save = async (): Promise<RequestFailure | undefined> => {
    if (failed) return failed;
    if (closed) return BILLING_UNAVAILABLE;
    dirty = false;
    clearTimers();
    while (inFlight) {
      const prev = await inFlight;
      if (prev) return prev;
      if (failed) return failed;
      if (closed) return BILLING_UNAVAILABLE;
      dirty = false;
      clearTimers();
    }
    clearTimers();
    const run = write();
    inFlight = run;
    const err = await run;
    if (inFlight === run) inFlight = undefined;
    if (err) {
      failed = err;
      return err;
    }
    lastPersistedAtMs = Date.now();
    if (!closed) {
      flushOrSchedule();
    }
    return undefined;
  };

  const failure = (): RequestFailure | undefined => failed;

  return {
    notify,
    save,
    failure,
    async close() {
      closed = true;
      dirty = false;
      clearTimers();
      while (inFlight) {
        await inFlight;
      }
    },
  };
}
