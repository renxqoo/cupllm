import type { AuthFallbackStore } from "../auth-fallback-store.ts";

export function createTestAuthStore(clock: () => number = Date.now): AuthFallbackStore {
  const states = new Map<string, { payload: object; expiresAtMs: number }>();
  const windows = new Map<string, { count: number; expiresAtMs: number }>();
  const live = (key: string) => {
    const window = windows.get(key);
    if (window && window.expiresAtMs > clock()) return window;
    windows.delete(key);
    return undefined;
  };
  const view = ({ count, expiresAtMs }: { count: number; expiresAtMs: number }) => ({
    count,
    ttlSec: Math.max(1, Math.ceil((expiresAtMs - clock()) / 1000)),
  });
  return {
    async put(key, payload, ttlSec) {
      states.set(key, { payload, expiresAtMs: clock() + ttlSec * 1000 });
    },
    async take(key) {
      const state = states.get(key);
      states.delete(key);
      return state && state.expiresAtMs > clock() ? state.payload : null;
    },
    async bump(key, windowSec, resetAtCount) {
      const window = live(key) ?? { count: 0, expiresAtMs: 0 };
      window.count += 1;
      if (window.count === 1 || window.count === resetAtCount)
        window.expiresAtMs = clock() + windowSec * 1000;
      windows.set(key, window);
      return view(window);
    },
    async read(key) {
      const window = live(key);
      return window ? view(window) : null;
    },
    async remove(keys) {
      for (const key of keys) windows.delete(key);
    },
  };
}
