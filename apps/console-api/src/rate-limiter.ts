import { GatewayError } from "@gateway/contracts";
import type { SessionAudience } from "@gateway/db";
import { sha256 } from "@gateway/runtime";
import { addressBlock } from "@gateway/runtime";
import type { AttemptStore } from "./auth-fallback-store.ts";
import type { ConsoleRedis } from "./redis.ts";

export type AuthRateLimitDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "ip_rate_limit" | "account_lockout";
      readonly retryAfterSec: number;
    };

export type AuthRateLimiterOptions = {
  readonly redis?: ConsoleRedis | null | undefined;
  readonly fallback?: AttemptStore | undefined;
  readonly redisKeyPrefix?: string | undefined;
  readonly ipMaxAttempts?: number | undefined;
  readonly ipWindowSec?: number | undefined;
  readonly maxConsecutiveFailures?: number | undefined;
  readonly lockoutWindowSec?: number | undefined;
  readonly emailMaxConsecutiveFailures?: number | undefined;
  readonly emailLockoutWindowSec?: number | undefined;
};

export type AuthRateLimiterInput = {
  readonly scope: SessionAudience;
  readonly ip: string;
  readonly email: string;
};

export type IpRateLimitInput = {
  readonly scope: SessionAudience;
  readonly ip: string;
  readonly bucket?: string | undefined;
  readonly maxAttempts?: number | undefined;
  readonly windowSec?: number | undefined;
};

export type AuthRateLimiter = {
  checkAndConsumeAttempt(input: AuthRateLimiterInput): Promise<AuthRateLimitDecision>;
  checkAndConsumeIpAttempt(input: IpRateLimitInput): Promise<AuthRateLimitDecision>;
  recordFailure(input: AuthRateLimiterInput): Promise<{
    readonly locked: boolean;
    readonly failures: number;
    readonly retryAfterSec: number;
  }>;
  recordSuccess(input: AuthRateLimiterInput): Promise<void>;
  close(): Promise<void>;
};

const CHECK_AND_CONSUME_LUA =
  "local function ck(k,m,w) if k=='' or m<=0 then return nil end if tonumber(redis.call('GET',k) or '0')>=m then local t=redis.call('TTL',k); if t<0 then redis.call('EXPIRE',k,w); t=w end return t end return nil end " +
  "local t1=ck(KEYS[1],tonumber(ARGV[1]),tonumber(ARGV[2])); if t1 then return {1,t1} end " +
  "local t2=ck(KEYS[3],tonumber(ARGV[5]),tonumber(ARGV[6])); if t2 then return {1,t2} end " +
  "local c=redis.call('INCR',KEYS[2]); local w=tonumber(ARGV[4]); local t=redis.call('TTL',KEYS[2]); " +
  "if c==1 or t<0 then redis.call('EXPIRE',KEYS[2],w); t=w end " +
  "if c>tonumber(ARGV[3]) then return {2,t} end return {0,0}";

const CHECK_IP_BUCKET_LUA =
  "local function bp(k,m,w) local c=redis.call('INCR',k); local t=redis.call('TTL',k); if c==1 or t<0 then redis.call('EXPIRE',k,w); t=w end if c>m then return t end return nil end " +
  "local t1=bp(KEYS[1],tonumber(ARGV[1]),tonumber(ARGV[2])); if t1 then return {2,t1} end " +
  "if KEYS[2]~='' then local t2=bp(KEYS[2],tonumber(ARGV[3]),tonumber(ARGV[4])); if t2 then return {2,t2} end end return {0,0}";

const RECORD_FAILURE_LUA =
  "local function inc(k,m,w) local c=redis.call('INCR',k); local t=redis.call('TTL',k); if c==1 or c==m or t<0 then redis.call('EXPIRE',k,w); t=w end return c,t end " +
  "local pc,pt=inc(KEYS[1],tonumber(ARGV[1]),tonumber(ARGV[2])); local el,et=0,0; local em,ew=tonumber(ARGV[3]),tonumber(ARGV[4]); " +
  "if KEYS[2]~='' and em>0 then local ec; ec,et=inc(KEYS[2],em,ew); if ec>=em then el=1 end end " +
  "local lk=(pc>=tonumber(ARGV[1]) or el==1) and 1 or 0; local r=(el==1 and et>pt) and et or pt; return {lk,pc,r}";

const posInt = (val: number | undefined, fallback: number) =>
  Math.max(1, Math.trunc(val ?? fallback));

export function createAuthRateLimiter(options: AuthRateLimiterOptions = {}): AuthRateLimiter {
  const { redis, fallback } = options;
  const prefix = options.redisKeyPrefix ?? "stg";
  const ipMaxAttempts = posInt(options.ipMaxAttempts, 60);
  const ipWindowSec = posInt(options.ipWindowSec, 900);
  const maxFails = posInt(options.maxConsecutiveFailures, 5);
  const lockWinSec = posInt(options.lockoutWindowSec, 900);
  const emailMaxFails = posInt(options.emailMaxConsecutiveFailures, Math.max(20, maxFails * 4));
  const emailLockSec = posInt(options.emailLockoutWindowSec, lockWinSec);
  let closed = false;

  const unavailable = (cause: unknown) =>
    new GatewayError(
      503,
      "rate_limiter_unavailable",
      "Login rate limiter is temporarily unavailable",
      { cause },
    );

  const evaluate = async <T>(
    args: readonly (string | number)[],
    read: (reply: readonly unknown[]) => T,
    useFallback: (store: AttemptStore) => Promise<T>,
  ): Promise<T> => {
    if (closed) throw unavailable(undefined);
    let failure: unknown;
    if (redis) {
      try {
        return read((await redis.send("EVAL", args)) as readonly unknown[]);
      } catch (error) {
        failure = error;
      }
    }
    if (!fallback) throw unavailable(failure);
    try {
      return await useFallback(fallback);
    } catch (error) {
      throw unavailable(error);
    }
  };

  const consume = async (
    store: AttemptStore,
    key: string,
    maxAttempts: number,
    windowSec: number,
  ): Promise<AuthRateLimitDecision> => {
    const { count, ttlSec } = await store.bump(key, windowSec);
    return count > maxAttempts
      ? { allowed: false, reason: "ip_rate_limit", retryAfterSec: ttlSec }
      : { allowed: true };
  };

  const authKeys = (input: AuthRateLimiterInput) => {
    const ip = addressBlock(input.ip) || "unknown";
    const email = input.email.trim().toLowerCase();
    return {
      ipKey: `${prefix}:auth_rl:ip:${input.scope}:${sha256(ip)}`,
      failKey: `${prefix}:auth_rl:fail:${input.scope}:${sha256(`${ip}\0${email}`)}`,
      emailFailKey: email ? `${prefix}:auth_rl:email_fail:${input.scope}:${sha256(email)}` : "",
    };
  };

  const ipKeys = (input: IpRateLimitInput) => {
    const ip = addressBlock(input.ip) || "unknown";
    const bucket = input.bucket?.trim();
    return {
      ipKey: `${prefix}:auth_rl:ip:${input.scope}:${sha256(ip)}`,
      bucketKey: bucket
        ? `${prefix}:auth_rl:bucket:${input.scope}:${sha256(`${bucket}\0${ip}`)}`
        : "",
      bucketMax: posInt(input.maxAttempts, ipMaxAttempts),
      bucketWin: posInt(input.windowSec, ipWindowSec),
    };
  };

  return {
    checkAndConsumeAttempt(input) {
      const { ipKey, failKey, emailFailKey } = authKeys(input);
      return evaluate<AuthRateLimitDecision>(
        [
          CHECK_AND_CONSUME_LUA,
          3,
          failKey,
          ipKey,
          emailFailKey,
          maxFails,
          lockWinSec,
          ipMaxAttempts,
          ipWindowSec,
          emailMaxFails,
          emailLockSec,
        ],
        (reply) => {
          const status = Number(reply[0] ?? 0);
          const retryAfterSec = Math.max(1, Number(reply[1] ?? lockWinSec));
          if (status === 1) return { allowed: false, reason: "account_lockout", retryAfterSec };
          if (status === 2) return { allowed: false, reason: "ip_rate_limit", retryAfterSec };
          return { allowed: true };
        },
        async (store) => {
          const lockouts = [
            { key: failKey, max: maxFails },
            ...(emailFailKey ? [{ key: emailFailKey, max: emailMaxFails }] : []),
          ];
          for (const { key, max } of lockouts) {
            const window = await store.read(key);
            if (window && window.count >= max)
              return { allowed: false, reason: "account_lockout", retryAfterSec: window.ttlSec };
          }
          return consume(store, ipKey, ipMaxAttempts, ipWindowSec);
        },
      );
    },

    checkAndConsumeIpAttempt(input) {
      const { ipKey, bucketKey, bucketMax, bucketWin } = ipKeys(input);
      return evaluate<AuthRateLimitDecision>(
        [
          CHECK_IP_BUCKET_LUA,
          2,
          ipKey,
          bucketKey,
          ipMaxAttempts,
          ipWindowSec,
          bucketMax,
          bucketWin,
        ],
        (reply) =>
          Number(reply[0] ?? 0) === 2
            ? {
                allowed: false,
                reason: "ip_rate_limit",
                retryAfterSec: Math.max(1, Number(reply[1] ?? ipWindowSec)),
              }
            : { allowed: true },
        async (store) => {
          const decision = await consume(store, ipKey, ipMaxAttempts, ipWindowSec);
          if (!decision.allowed || !bucketKey) return decision;
          return consume(store, bucketKey, bucketMax, bucketWin);
        },
      );
    },

    recordFailure(input) {
      const { failKey, emailFailKey } = authKeys(input);
      return evaluate(
        [
          RECORD_FAILURE_LUA,
          2,
          failKey,
          emailFailKey,
          maxFails,
          lockWinSec,
          emailMaxFails,
          emailLockSec,
        ],
        (reply) => ({
          locked: Number(reply[0] ?? 0) === 1,
          failures: Number(reply[1] ?? 1),
          retryAfterSec: Math.max(1, Number(reply[2] ?? lockWinSec)),
        }),
        async (store) => {
          const pair = await store.bump(failKey, lockWinSec, maxFails);
          const email = emailFailKey
            ? await store.bump(emailFailKey, emailLockSec, emailMaxFails)
            : null;
          const emailLocked = email !== null && email.count >= emailMaxFails;
          return {
            locked: pair.count >= maxFails || emailLocked,
            failures: pair.count,
            retryAfterSec: emailLocked ? Math.max(pair.ttlSec, email.ttlSec) : pair.ttlSec,
          };
        },
      );
    },

    async recordSuccess(input) {
      const { failKey, emailFailKey } = authKeys(input);
      const keys = emailFailKey ? [failKey, emailFailKey] : [failKey];
      if (redis && !closed) {
        const cleared = await redis.send("DEL", keys).then(
          () => true,
          () => false,
        );
        if (cleared) return;
      }
      await fallback?.remove(keys).catch(() => undefined);
    },

    async close() {
      closed = true;
    },
  };
}
