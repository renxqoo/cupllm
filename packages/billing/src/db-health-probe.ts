import type { SQL } from "bun";

const DEFAULT_DATABASE_PROBE_MS = 1_000;

export type DatabaseHealthProbe = {
  readonly isDown: () => boolean;
  readonly markFromResults: (results: readonly { readonly databaseDown?: boolean }[]) => void;
  readonly ready: () => Promise<boolean>;
};

export function createDatabaseHealthProbe(
  db: SQL,
  probeTimeoutMs = DEFAULT_DATABASE_PROBE_MS,
): DatabaseHealthProbe {
  let databaseDown = false;
  let generation = 0;
  let activeProbe: Promise<boolean> | null = null;
  let probedAtMs = 0;

  const probeDatabase = async (): Promise<boolean> => {
    const startGeneration = generation;
    const { promise: expired, resolve } = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => resolve(false), probeTimeoutMs);
    timer.unref();
    const answered = Promise.resolve()
      .then(() => db`SELECT 1`)
      .then(
        () => true,
        () => false,
      );
    const isReady = await Promise.race([answered, expired]);
    clearTimeout(timer);
    probedAtMs = Date.now();
    activeProbe = null;
    if (generation === startGeneration) {
      databaseDown = !isReady;
      return isReady;
    }
    return !databaseDown;
  };

  return {
    isDown: () => databaseDown,
    markFromResults(results) {
      generation += 1;
      databaseDown = results.some((result) => result.databaseDown);
    },
    async ready() {
      if (!databaseDown) return true;
      if (!activeProbe && Date.now() - probedAtMs < probeTimeoutMs) return false;
      activeProbe ??= probeDatabase();
      return activeProbe;
    },
  };
}
