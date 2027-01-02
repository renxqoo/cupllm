import { ModelError } from "@gateway/ai/values";
import { firstContentTimeout } from "../lifecycle.ts";

export type IdleTimeoutEntry = {
  deadlineMs: number;
  readonly onTimeout: () => void;
};

type InternalIdleEntry = IdleTimeoutEntry & {
  heapIndex: number;
};

function siftUpIdle(heap: InternalIdleEntry[], idx: number): void {
  const item = heap[idx]!;
  while (idx > 0) {
    const parentIdx = (idx - 1) >> 1;
    const parent = heap[parentIdx]!;
    if (parent.deadlineMs <= item.deadlineMs) break;
    heap[idx] = parent;
    parent.heapIndex = idx;
    idx = parentIdx;
  }
  heap[idx] = item;
  item.heapIndex = idx;
}

function siftDownIdle(heap: InternalIdleEntry[], idx: number): void {
  const len = heap.length;
  const item = heap[idx]!;
  for (;;) {
    const left = (idx << 1) + 1;
    if (left >= len) break;
    const right = left + 1;
    let smallest = left;
    if (right < len && heap[right]!.deadlineMs < heap[left]!.deadlineMs) {
      smallest = right;
    }
    const child = heap[smallest]!;
    if (item.deadlineMs <= child.deadlineMs) break;
    heap[idx] = child;
    child.heapIndex = idx;
    idx = smallest;
  }
  heap[idx] = item;
  item.heapIndex = idx;
}

function removeIdleNode(heap: InternalIdleEntry[], node: InternalIdleEntry): void {
  const idx = node.heapIndex;
  if (idx < 0) return;
  const prevDeadline = node.deadlineMs;
  node.heapIndex = -1;
  const last = heap.pop()!;
  if (idx < heap.length) {
    heap[idx] = last;
    last.heapIndex = idx;
    if (last.deadlineMs < prevDeadline) siftUpIdle(heap, idx);
    else siftDownIdle(heap, idx);
  }
}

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
  const heap: InternalIdleEntry[] = [];
  const paused = new Set<InternalIdleEntry>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopTimerIfEmpty = (): void => {
    if (heap.length === 0 && paused.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const sweep = (nowOverride?: number): void => {
    const currentMs = nowOverride ?? nowMs();
    while (heap.length > 0 && currentMs >= heap[0]!.deadlineMs) {
      const entry = heap[0]!;
      removeIdleNode(heap, entry);
      try {
        entry.onTimeout();
      } catch {}
    }
    stopTimerIfEmpty();
  };

  return {
    get size() {
      return heap.length + paused.size;
    },
    get timerActive() {
      return timer !== null;
    },
    register(deadlineMs: number, onTimeout: () => void): IdleTimeoutEntry {
      const pausedDeadline = deadlineMs === Number.POSITIVE_INFINITY;
      const normalized = pausedDeadline
        ? Number.POSITIVE_INFINITY
        : Number.isFinite(deadlineMs)
          ? deadlineMs
          : Number.NEGATIVE_INFINITY;
      const entry: InternalIdleEntry = { deadlineMs: normalized, onTimeout, heapIndex: -1 };
      if (!pausedDeadline) {
        entry.heapIndex = heap.length;
        heap.push(entry);
        siftUpIdle(heap, entry.heapIndex);
      } else {
        paused.add(entry);
      }
      if (timer === null) {
        timer = setInterval(() => {
          sweep();
        }, tickMs);
        timer.unref();
      }
      return entry;
    },
    touch(entry: IdleTimeoutEntry, deadlineMs: number): void {
      const node = entry as InternalIdleEntry;
      const pausedDeadline = deadlineMs === Number.POSITIVE_INFINITY;
      const normalized = pausedDeadline
        ? Number.POSITIVE_INFINITY
        : Number.isFinite(deadlineMs)
          ? deadlineMs
          : Number.NEGATIVE_INFINITY;
      if (node.heapIndex >= 0) {
        if (pausedDeadline) {
          removeIdleNode(heap, node);
          node.deadlineMs = normalized;
          paused.add(node);
        } else {
          const prevDeadline = node.deadlineMs;
          node.deadlineMs = normalized;
          if (normalized < prevDeadline) siftUpIdle(heap, node.heapIndex);
          else if (normalized > prevDeadline) siftDownIdle(heap, node.heapIndex);
        }
        return;
      }
      node.deadlineMs = normalized;
      if (paused.has(node) && !pausedDeadline) {
        paused.delete(node);
        node.heapIndex = heap.length;
        heap.push(node);
        siftUpIdle(heap, node.heapIndex);
      }
    },
    unregister(entry: IdleTimeoutEntry): void {
      const node = entry as InternalIdleEntry;
      if (node.heapIndex >= 0) {
        removeIdleNode(heap, node);
      } else {
        paused.delete(node);
      }
      stopTimerIfEmpty();
    },
    sweep,
    clear(): void {
      for (let i = 0; i < heap.length; i++) heap[i]!.heapIndex = -1;
      heap.length = 0;
      paused.clear();
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

export const sharedStreamIdleWheel: SharedIdleTimeoutWheel = createSharedIdleTimeoutWheel();

const YIELD_AFTER_BYTES = 1024 * 1024;

export type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;

export type StreamReadGuard = {
  readFirst(deadlineMs: number): Promise<StreamReadResult>;
  read(timeoutMs: number): Promise<StreamReadResult>;
  dispose(): void;
};

export function createStreamReadGuard(input: {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly maxReadBytes?: number | undefined;
  readonly clientSignal?: AbortSignal | undefined;
  readonly canEndOnReadFailure?: (() => boolean) | undefined;
  readonly disconnectGraceMs?: (() => number) | undefined;
  readonly drainSignal?: AbortSignal | undefined;
  readonly wheel?: SharedIdleTimeoutWheel | undefined;
  readonly abortUpstream?: ((reason: unknown) => void) | undefined;
}): StreamReadGuard {
  const { reader, clientSignal, drainSignal, abortUpstream } = input;
  const wheel = input.wheel ?? sharedStreamIdleWheel;
  const maxReadBytes = Math.max(1, Math.trunc(input.maxReadBytes ?? Infinity));
  let buffered: Uint8Array | undefined;
  let processedBytes = 0;
  let abortError: ModelError | null = null;
  let idleEntry: IdleTimeoutEntry | null = null;
  let disposed = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  const takeBatch = (bytes: Uint8Array): StreamReadResult => {
    const value = new Uint8Array(bytes.subarray(0, maxReadBytes));
    buffered = bytes.byteLength > maxReadBytes ? bytes.subarray(maxReadBytes) : undefined;
    processedBytes += value.byteLength;
    return { done: false, value };
  };

  const triggerAbort = (error: ModelError): void => {
    if (abortError !== null) return;
    abortError = error;
    buffered = undefined;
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
  const readUntil = async (limitMs: number, first: boolean): Promise<StreamReadResult> => {
    if (processedBytes >= YIELD_AFTER_BYTES) {
      processedBytes = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (abortError) throw abortError;
    if (disposed) return { done: true, value: undefined };
    const now = performance.now();
    const deadlineMs = first ? limitMs : now + limitMs;
    const remaining = deadlineMs - now;
    const expire = first ? onFirstTimeout : onIdleTimeout;
    if (!Number.isFinite(remaining) || remaining <= 0) {
      expire();
      throw abortError;
    }
    if (buffered) return takeBatch(buffered);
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
      if (!result.done && !disposed) {
        if (result.value.byteLength > maxReadBytes) return takeBatch(result.value);
        processedBytes += result.value.byteLength;
      }
      return result;
    } catch (error) {
      if (!clientSignal?.aborted && !drainSignal?.aborted && input.canEndOnReadFailure?.())
        return { done: true, value: undefined };
      if (abortError) throw abortError;
      if (error instanceof ModelError) throw error;
      throw new ModelError(
        502,
        "upstream_stream_error",
        error instanceof Error ? error.message : "Upstream stream error",
        { cause: error },
      );
    } finally {
      if (timer) clearTimeout(timer);
      if (idleEntry !== null) wheel.touch(idleEntry, Number.POSITIVE_INFINITY);
    }
  };
  return {
    readFirst: (deadlineMs) => readUntil(deadlineMs, true),
    read: (timeoutMs) => readUntil(timeoutMs, false),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      buffered = undefined;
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
