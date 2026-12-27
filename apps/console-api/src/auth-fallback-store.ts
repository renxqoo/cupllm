import type { SQL } from "bun";

export type AttemptWindow = { readonly count: number; readonly ttlSec: number };

export type AttemptStore = {
  bump(key: string, windowSec: number, resetAtCount?: number): Promise<AttemptWindow>;
  read(key: string): Promise<AttemptWindow | null>;
  remove(keys: readonly string[]): Promise<void>;
};

export type AuthFallbackStore = AttemptStore & {
  put(key: string, payload: object, ttlSec: number): Promise<void>;
  take(key: string): Promise<unknown>;
};

type AttemptRow = { attempts: number; ttl_sec: number };

const toWindow = (row: AttemptRow): AttemptWindow => ({
  count: Number(row.attempts),
  ttlSec: Math.max(1, Number(row.ttl_sec)),
});

export function createAuthFallbackStore(db: SQL): AuthFallbackStore {
  const removeExpired = async (): Promise<void> => {
    await db`DELETE FROM public.auth_fallback_states WHERE expires_at <= now()`;
  };
  return {
    async bump(key, windowSec, resetAtCount = 0) {
      const [row] = await db<AttemptRow[]>`
        INSERT INTO public.auth_fallback_states AS s (key, attempts, expires_at)
        VALUES (${key}, 1, now() + make_interval(secs => ${windowSec}))
        ON CONFLICT (key) DO UPDATE SET
          attempts = CASE WHEN s.expires_at <= now() THEN 1 ELSE s.attempts + 1 END,
          expires_at = CASE
            WHEN s.expires_at <= now() OR s.attempts + 1 = ${resetAtCount}
              THEN EXCLUDED.expires_at
            ELSE s.expires_at
          END
        RETURNING attempts, ceil(extract(epoch FROM expires_at - now()))::int AS ttl_sec
      `;
      const window = toWindow(row!);
      if (window.count === 1) await removeExpired();
      return window;
    },
    async read(key) {
      const [row] = await db<AttemptRow[]>`
        SELECT attempts, ceil(extract(epoch FROM expires_at - now()))::int AS ttl_sec
        FROM public.auth_fallback_states
        WHERE key = ${key} AND expires_at > now()
      `;
      return row ? toWindow(row) : null;
    },
    async remove(keys) {
      for (const key of keys) await db`DELETE FROM public.auth_fallback_states WHERE key = ${key}`;
    },
    async put(key, payload, ttlSec) {
      await removeExpired();
      await db`
        INSERT INTO public.auth_fallback_states (key, payload, expires_at)
        VALUES (${key}, ${db.json(payload)}, now() + make_interval(secs => ${ttlSec}))
      `;
    },
    async take(key) {
      const [row] = await db<{ payload: unknown }[]>`
        DELETE FROM public.auth_fallback_states
        WHERE key = ${key}
        RETURNING CASE WHEN expires_at > now() THEN payload END AS payload
      `;
      return row?.payload ?? null;
    },
  };
}
