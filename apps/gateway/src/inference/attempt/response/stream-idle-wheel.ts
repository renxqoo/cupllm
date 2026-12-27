import { ModelError } from "@gateway/ai/values";
import { firstContentTimeout } from "../lifecycle.ts";

export type IdleTimeoutEntry = {
  deadlineMs: number;
  readonly onTimeout: () => void;
};

export type SharedIdleTimeoutWheelOptions = {
  readonly tickMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
};

export type SharedIdleTimeoutWheel = {
  readonly size: number;
  readonly timerActive: boolean;
  register(deadlineMs: number, onTimeout: () => void): IdleTimeoutEntry;
  touch(entry: IdleTimeoutEntry, deadlineMs: number): void;
  unregister(entry: IdleTimeoutEntry): void;
  sweep(nowMs?: number): void;
  clear(): void;
};

export function createSharedIdleTimeoutWheel(
  options: SharedIdleTimeoutWheelOptions = {},
): SharedIdleTimeoutWheel {
  const tickMs = Math.max(10, Math.trunc(options.tickMs ?? 250));
  const nowMs = options.nowMs ?? (() => Date.now());
  const entries = new Set<IdleTimeoutEntry>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopTimerIfEmpty = (): void => {
    if (entries.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const sweep = (nowOverride?: number): void => {
    const currentMs = nowOverride ?? nowMs();
    for (const entry of entries) {
      if (currentMs >= entry.deadlineMs) {
        entries.delete(entry);
        try {
          entry.onTimeout();
        } catch {}
      }
    }
    stopTimerIfEmpty();
  };

  return {
    get size() {
      return entries.size;
    },
    get timerActive() {
      return timer !== null;
    },
    register(deadlineMs: number, onTimeout: () => void): IdleTimeoutEntry {
      const entry: IdleTimeoutEntry = { deadlineMs, onTimeout };
      entries.add(entry);
      if (timer === null) {
        timer = setInterval(() => {
          sweep();
        }, tickMs);
        timer.unref();
      }
      return entry;
    },
    touch(entry: IdleTimeoutEntry, deadlineMs: number): void {
      entry.deadlineMs = deadlineMs;
    },
    unregister(entry: IdleTimeoutEntry): void {
      entries.delete(entry);
      stopTimerIfEmpty();
    },
    sweep,
    clear(): void {
      entries.clear();
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

export const sharedStreamIdleWheel: SharedIdleTimeoutWheel = createSharedIdleTimeoutWheel();

export type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;

export type StreamReadGuard = {
  readFirst(deadlineMs: number): Promise<StreamReadResult>;
  read(timeoutMs: number): Promise<StreamReadResult>;
  dispose(): void;
};

export function createStreamReadGuard(input: {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly clientSignal?: AbortSignal | undefined;
  readonly disconnectGraceMs?: (() => number) | undefined;
  readonly drainSignal?: AbortSignal | undefined;
  readonly wheel?: SharedIdleTimeoutWheel | undefined;
  readonly abortUpstream?: ((reason: unknown) => void) | undefined;
}): StreamReadGuard {
  const { reader, clientSignal, drainSignal, abortUpstream } = input;
  const wheel = input.wheel ?? sharedStreamIdleWheel;
  let abortError: ModelError | null = null;
  let idleEntry: IdleTimeoutEntry | null = null;
  let disposed = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  const triggerAbort = (error: ModelError): void => {
    if (abortError !== null) return;
    abortError = error;
    if (idleEntry !== null) {
      wheel.unregister(idleEntry);
      idleEntry = null;
    }
    void reader.cancel(error).catch(() => undefined);
    abortUpstream?.(error);
  };

  const abandon = (): void => {
    triggerAbort(new ModelError(499, "client_aborted", "Client disconnected"));
  };
  const onClientAbort = (): void => {
    const graceMs = input.disconnectGraceMs?.() ?? 0;
    if (graceMs <= 0) return abandon();
    graceTimer = setTimeout(abandon, graceMs);
    graceTimer.unref();
  };
  const onDrainAbort = (): void => {
    triggerAbort(new ModelError(503, "gateway_draining", "Gateway is shutting down"));
  };
  const onIdleTimeout = (): void => {
    triggerAbort(new ModelError(502, "stream_idle_timeout", "Upstream stream idle timeout"));
  };

  if (clientSignal) {
    if (clientSignal.aborted) onClientAbort();
    else clientSignal.addEventListener("abort", onClientAbort, { once: true });
  }
  if (drainSignal) {
    if (drainSignal.aborted) onDrainAbort();
    else drainSignal.addEventListener("abort", onDrainAbort, { once: true });
  }

  const onFirstTimeout = () => triggerAbort(firstContentTimeout());
  const readUntil = async (deadlineMs: number, first: boolean): Promise<StreamReadResult> => {
    if (abortError) throw abortError;
    const remaining = deadlineMs - performance.now();
    const expire = first ? onFirstTimeout : onIdleTimeout;
    if (remaining <= 0) {
      expire();
      throw abortError;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (first) {
      timer = setTimeout(expire, Math.ceil(remaining));
      timer.unref();
    } else {
      const deadline = Date.now() + remaining;
      if (idleEntry === null) idleEntry = wheel.register(deadline, onIdleTimeout);
      else wheel.touch(idleEntry, deadline);
    }
    try {
      const result = await reader.read();
      if (performance.now() >= deadlineMs) expire();
      if (abortError) throw abortError;
      return result;
    } catch (error) {
      throw abortError ?? error;
    } finally {
      if (timer) clearTimeout(timer);
      if (idleEntry !== null) wheel.touch(idleEntry, Number.POSITIVE_INFINITY);
    }
  };
  return {
    readFirst: (deadlineMs) => readUntil(deadlineMs, true),
    read: (timeoutMs) => readUntil(performance.now() + timeoutMs, false),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearTimeout(graceTimer);
      if (idleEntry !== null) {
        wheel.unregister(idleEntry);
        idleEntry = null;
      }
      if (clientSignal) clientSignal.removeEventListener("abort", onClientAbort);
      if (drainSignal) drainSignal.removeEventListener("abort", onDrainAbort);
    },
  };
}
