import { isPgContention, isPgUnavailable } from "@gateway/db";

const RETRY_DELAY_MS = 500;
const RETRY_WINDOW_MS = 300_000;

export type OutageRetry = <T>(write: () => Promise<T>) => Promise<T>;

export function createOutageRetry(): OutageRetry {
  let failingSinceMs: number | undefined;
  return async (write) => {
    for (;;) {
      try {
        const result = await write();
        failingSinceMs = undefined;
        return result;
      } catch (error) {
        failingSinceMs ??= performance.now();
        if (
          !(isPgUnavailable(error) || isPgContention(error)) ||
          performance.now() - failingSinceMs > RETRY_WINDOW_MS
        )
          throw error;
      }
      await Bun.sleep(RETRY_DELAY_MS);
    }
  };
}
