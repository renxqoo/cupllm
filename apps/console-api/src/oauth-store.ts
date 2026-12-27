import { createHash, randomBytes } from "node:crypto";
import { GatewayError } from "@gateway/contracts";
import type { OAuthProvider } from "@gateway/db";
import type { AuthFallbackStore } from "./auth-fallback-store.ts";
import type { ConsoleRedis } from "./redis.ts";

export type StoredOAuthState = {
  readonly provider: OAuthProvider;
  readonly codeVerifier: string;
  readonly cookieNonceHash: string;
  readonly googleNonce: string;
  readonly returnTo: string;
  readonly referralCode: string | null;
  readonly redirectUri: string;
};

export type OAuthStateStore = {
  set(state: string, payload: StoredOAuthState, ttlSec: number): Promise<void>;
  consume(state: string): Promise<StoredOAuthState | null>;
  close(): Promise<void>;
};

export type CreateOAuthStateStoreOptions = {
  readonly redis?: ConsoleRedis | null | undefined;
  readonly redisKeyPrefix: string;
  readonly fallback: Pick<AuthFallbackStore, "put" | "take">;
};

export function createOAuthStateStore(options: CreateOAuthStateStoreOptions): OAuthStateStore {
  const { redis, fallback } = options;

  let closed = false;
  const keyFor = (state: string) => `${options.redisKeyPrefix}:oauth_state:${state}`;

  return {
    async set(state, payload, ttlSec) {
      if (closed) {
        throw new GatewayError(503, "oauth_state_unavailable", "OAuth state store closed");
      }
      const lifetimeSec = Math.trunc(ttlSec);
      if (lifetimeSec <= 0) return;
      const key = keyFor(state);
      if (!redis) return fallback.put(key, payload, lifetimeSec);
      await redis
        .send("SET", [key, JSON.stringify(payload), "EX", lifetimeSec])
        .catch(() => fallback.put(key, payload, lifetimeSec));
    },
    async consume(state) {
      if (closed) {
        throw new GatewayError(503, "oauth_state_unavailable", "OAuth state store closed");
      }
      const key = keyFor(state);
      const raw = await redis?.send("GETDEL", [key]).catch(() => null);
      if (typeof raw !== "string" || raw.length === 0)
        return (await fallback.take(key)) as StoredOAuthState | null;
      try {
        return JSON.parse(raw) as StoredOAuthState;
      } catch {
        return null;
      }
    },
    async close() {
      closed = true;
    },
  };
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}
