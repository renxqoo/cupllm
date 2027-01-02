export type CoalescingWriteQueue<T> = {
  readonly push: (entry: T) => void;
  readonly flush: () => void;
};

export function createCoalescingWriteQueue<T>(options: {
  readonly maxBatchSize: number;
  readonly coalesceDelayMs: number;
  readonly initialDelayMs?: number;
  readonly maxConcurrent?: number;
  readonly track: (work: Promise<void>) => void;
  readonly write: (batch: T[]) => Promise<void>;
}): CoalescingWriteQueue<T> {
  const { maxBatchSize, coalesceDelayMs, maxConcurrent = Infinity, track, write } = options;
  let pending: T[] = [];
  let active = 0;
  let cancelTimer: (() => void) | undefined;

  const flush = () => {
    cancelTimer?.();
    cancelTimer = undefined;
    if (!pending.length || active >= maxConcurrent) return;
    const batch = pending.length > maxBatchSize ? pending.splice(0, maxBatchSize) : pending;
    if (batch === pending) pending = [];
    active += 1;
    track(
      write(batch).finally(() => {
        active -= 1;
        if (maxConcurrent !== Infinity && pending.length > 0) flush();
      }),
    );
  };

  const push = (entry: T) => {
    pending.push(entry);
    if (active >= maxConcurrent) return;
    if (pending.length >= maxBatchSize) return flush();
    if (pending.length > 1) return;
    const delayMs = active > 0 ? coalesceDelayMs : (options.initialDelayMs ?? 0);
    if (delayMs > 0) {
      const timer = setTimeout(flush, delayMs);
      cancelTimer = () => clearTimeout(timer);
    } else {
      const immediate = setImmediate(flush);
      cancelTimer = () => clearImmediate(immediate);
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
