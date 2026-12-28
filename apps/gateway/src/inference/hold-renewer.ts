import type { RenewHoldItem } from "@gateway/billing";
import type { GatewayDeps } from "./types.ts";

type ActiveHoldEntry = {
  readonly orgId: string;
  readonly requestId: string;
  readonly ttlMs: number;
  readonly intervalMs: number;
  nextRenewAtMs: number;
  heapIndex: number;
};

type SharedHoldRenewer = {
  readonly entries: Map<string, ActiveHoldEntry>;
  readonly heap: ActiveHoldEntry[];
  timer: ReturnType<typeof setInterval> | null;
  tickMs: number;
};

function siftUpHold(heap: ActiveHoldEntry[], idx: number): void {
  const item = heap[idx]!;
  while (idx > 0) {
    const parentIdx = (idx - 1) >> 1;
    const parent = heap[parentIdx]!;
    if (parent.nextRenewAtMs <= item.nextRenewAtMs) break;
    heap[idx] = parent;
    parent.heapIndex = idx;
    idx = parentIdx;
  }
  heap[idx] = item;
  item.heapIndex = idx;
}

function siftDownHold(heap: ActiveHoldEntry[], idx: number): void {
  const len = heap.length;
  const item = heap[idx]!;
  for (;;) {
    const left = (idx << 1) + 1;
    if (left >= len) break;
    const right = left + 1;
    let smallest = left;
    if (right < len && heap[right]!.nextRenewAtMs < heap[left]!.nextRenewAtMs) {
      smallest = right;
    }
    const child = heap[smallest]!;
    if (item.nextRenewAtMs <= child.nextRenewAtMs) break;
    heap[idx] = child;
    child.heapIndex = idx;
    idx = smallest;
  }
  heap[idx] = item;
  item.heapIndex = idx;
}

function removeHoldNode(heap: ActiveHoldEntry[], node: ActiveHoldEntry): void {
  const idx = node.heapIndex;
  if (idx < 0) return;
  const prevAt = node.nextRenewAtMs;
  node.heapIndex = -1;
  const last = heap.pop()!;
  if (idx < heap.length) {
    heap[idx] = last;
    last.heapIndex = idx;
    if (last.nextRenewAtMs < prevAt) siftUpHold(heap, idx);
    else siftDownHold(heap, idx);
  }
}

const holdRenewers = new WeakMap<GatewayDeps["quotaGuard"], SharedHoldRenewer>();

export function registerSharedHoldRenewal(
  quotaGuard: GatewayDeps["quotaGuard"],
  orgId: string,
  requestId: string,
  ttlMs: number,
  intervalMs: number,
): () => void {
  let renewer = holdRenewers.get(quotaGuard);
  if (!renewer) {
    renewer = { entries: new Map(), heap: [], timer: null, tickMs: 0 };
    holdRenewers.set(quotaGuard, renewer);
  }
  const safeInterval = Math.max(10, Math.trunc(Math.min(intervalMs, ttlMs / 3)));
  const desiredTick = Math.min(1000, Math.max(10, Math.floor(safeInterval / 2)));
  const now = Date.now();
  const initialDelayMs = Math.max(10, Math.round(safeInterval * (0.9 + Math.random() * 0.2)));
  const prev = renewer.entries.get(requestId);
  if (prev) removeHoldNode(renewer.heap, prev);
  const entry: ActiveHoldEntry = {
    orgId,
    requestId,
    ttlMs,
    intervalMs: safeInterval,
    nextRenewAtMs: now + initialDelayMs,
    heapIndex: renewer.heap.length,
  };
  renewer.entries.set(requestId, entry);
  renewer.heap.push(entry);
  siftUpHold(renewer.heap, entry.heapIndex);
  if (!renewer.timer || desiredTick < renewer.tickMs) {
    if (renewer.timer) clearInterval(renewer.timer);
    renewer.tickMs = desiredTick;
    const currentRenewer = renewer;
    const timer = setInterval(() => {
      if (currentRenewer.heap.length === 0) {
        clearInterval(timer);
        if (currentRenewer.timer === timer) {
          currentRenewer.timer = null;
          currentRenewer.tickMs = 0;
        }
        return;
      }
      const tickNow = Date.now();
      const due: RenewHoldItem[] = [];
      const heap = currentRenewer.heap;
      while (heap.length > 0 && tickNow >= heap[0]!.nextRenewAtMs) {
        const top = heap[0]!;
        top.nextRenewAtMs = tickNow + top.intervalMs;
        siftDownHold(heap, 0);
        due.push({
          orgId: top.orgId,
          requestId: top.requestId,
          ttlMs: top.ttlMs,
        });
      }
      if (due.length > 0) {
        void quotaGuard.renewHoldBatch(due).catch(() => undefined);
      }
    }, desiredTick);
    timer.unref();
    renewer.timer = timer;
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    const existing = renewer.entries.get(requestId);
    if (existing === entry) {
      renewer.entries.delete(requestId);
      removeHoldNode(renewer.heap, entry);
    }
    if (renewer.entries.size === 0 && renewer.timer) {
      clearInterval(renewer.timer);
      renewer.timer = null;
      renewer.tickMs = 0;
    }
  };
}
