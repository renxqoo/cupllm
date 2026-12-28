export type CoalescingWriteQueue<T> = {
  readonly push: (entry: T) => void;
  readonly flush: () => void;
};

export function createCoalescingWriteQueue<T>(options: {
  readonly maxBatchSize: number;
  readonly coalesceDelayMs: number;
  readonly initialDelayMs?: number;
  readonly highLoadThreshold?: number;
  readonly singleFlight?: boolean;
  readonly track: (work: Promise<void>) => void;
  readonly write: (batch: T[]) => Promise<void>;
}): CoalescingWriteQueue<T> {
  const {
    maxBatchSize,
    coalesceDelayMs,
    initialDelayMs = 0,
    highLoadThreshold = 0,
    singleFlight = false,
    track,
    write,
  } = options;
  let pending: T[] = [];
  let active = 0;
  let highArmed = false;
  let armedAtMs = 0;
  let cancelTimer: (() => void) | undefined;

  const arm = (delayMs: number, isHigh: boolean) => {
    highArmed = isHigh;
    const timer = setTimeout(flush, delayMs);
    cancelTimer = () => clearTimeout(timer);
  };

  const flush = () => {
    cancelTimer?.();
    cancelTimer = undefined;
    highArmed = false;
    if (!pending.length || (singleFlight && active > 0)) return;
    const batch =
      singleFlight && pending.length > maxBatchSize ? pending.splice(0, maxBatchSize) : pending;
    if (batch === pending) pending = [];
    active += 1;
    track(
      write(batch).finally(() => {
        active -= 1;
        if (singleFlight && pending.length > 0) flush();
      }),
    );
  };

  const push = (entry: T) => {
    pending.push(entry);
    if (singleFlight && active > 0) return;
    if (pending.length >= maxBatchSize) return flush();
    if (pending.length === 1) {
      const delayMs = active > 0 ? coalesceDelayMs : initialDelayMs;
      if (delayMs > 0) {
        armedAtMs = Date.now();
        arm(delayMs, active > 0);
      } else {
        const immediate = setImmediate(flush);
        cancelTimer = () => clearImmediate(immediate);
      }
      return;
    }
    if (
      !highArmed &&
      highLoadThreshold > 0 &&
      coalesceDelayMs > initialDelayMs &&
      pending.length >= highLoadThreshold
    ) {
      cancelTimer?.();
      const elapsed = Date.now() - armedAtMs;
      arm(Math.max(1, coalesceDelayMs - elapsed), true);
    }
  };

  return { push, flush };
}

export type DebouncedIdQueue = {
  readonly pushMany: (ids: readonly string[]) => void;
  readonly flush: () => void;
};

export function createDebouncedIdQueue(options: {
  readonly maxBatchSize: number;
  readonly delayMs: number;
  readonly track: (work: Promise<void>) => void;
  readonly flushIds: (ids: readonly string[]) => Promise<void>;
}): DebouncedIdQueue {
  const { maxBatchSize, delayMs, track, flushIds } = options;
  let pending: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    track(flushIds(batch));
  };

  const pushMany = (ids: readonly string[]) => {
    for (const id of ids) {
      pending.push(id);
      if (pending.length >= maxBatchSize) flush();
    }
    if (pending.length > 0) timer ??= setTimeout(flush, delayMs);
  };

  return { pushMany, flush };
}
