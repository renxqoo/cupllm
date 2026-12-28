export async function runBoundedConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(items.length, Math.trunc(concurrency)));
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  const lanes = Array.from({ length: limit }, async () => {
    for (;;) {
      if (failed) return;
      const idx = nextIndex;
      if (idx >= items.length) return;
      nextIndex = idx + 1;
      try {
        await worker(items[idx]!, idx);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  });
  await Promise.allSettled(lanes);
  if (failed) throw firstError;
}
