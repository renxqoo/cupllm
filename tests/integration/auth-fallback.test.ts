import { afterAll, beforeAll, expect, test } from "bun:test";
import { createAuthFallbackStore } from "../../apps/console-api/src/auth-fallback-store.ts";
import { createConsoleApps, loadConsoleConfig } from "../../apps/console-api/src/index.ts";
import { createOAuthStateStore } from "../../apps/console-api/src/oauth-store.ts";
import { createAuthRateLimiter } from "../../apps/console-api/src/rate-limiter.ts";
import { startIsolatedPgRedis } from "./v6-test-infra.ts";

let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>>;

beforeAll(async () => {
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-auth-fallback-",
    pgUser: "auth_fallback_pg",
    dbName: "stg_auth_fallback",
  });
});

afterAll(async () => {
  await infra?.stop();
});

const redisDown = {
  send: async () => {
    throw new Error("connect ECONNREFUSED");
  },
  close: async () => undefined,
};

const limiter = () =>
  createAuthRateLimiter({
    redis: redisDown,
    fallback: createAuthFallbackStore(infra.consoleDb),
    ipMaxAttempts: 4,
    ipWindowSec: 60,
    maxConsecutiveFailures: 2,
    lockoutWindowSec: 120,
  });

test("symptom: nobody could sign in while Redis was down", async () => {
  const target = { scope: "client" as const, ip: "203.0.113.1", email: "a@b.com" };
  expect(await limiter().checkAndConsumeAttempt(target)).toEqual({ allowed: true });
  expect(await limiter().recordFailure(target)).toMatchObject({ locked: false, failures: 1 });
  expect(await limiter().recordFailure(target)).toMatchObject({ locked: true, failures: 2 });
  const locked = await limiter().checkAndConsumeAttempt(target);
  expect(locked).toMatchObject({ allowed: false, reason: "account_lockout" });
  expect(locked).toHaveProperty("retryAfterSec", 120);

  await limiter().recordSuccess(target);
  expect(await limiter().checkAndConsumeAttempt(target)).toEqual({ allowed: true });
});

test("concurrent attempts from one address share one limit across console instances", async () => {
  const target = { scope: "client" as const, ip: "203.0.113.2" };
  const decisions = await Promise.all(
    Array.from({ length: 10 }, () => limiter().checkAndConsumeIpAttempt(target)),
  );
  expect(decisions.filter(({ allowed }) => allowed)).toHaveLength(4);
  expect(decisions.find(({ allowed }) => !allowed)).toMatchObject({ reason: "ip_rate_limit" });
});

test("an expired limit starts again and its row is removed", async () => {
  const store = createAuthFallbackStore(infra.consoleDb);
  await store.bump("old", 60);
  await store.bump("old", 60);
  await infra.db`UPDATE public.auth_fallback_states SET expires_at = now() - interval '1 second' WHERE key = 'old'`;
  expect(await store.read("old")).toBeNull();
  expect(await store.bump("new", 60)).toEqual({ count: 1, ttlSec: 60 });
  expect(await infra.db`SELECT 1 FROM public.auth_fallback_states WHERE key = 'old'`).toHaveLength(
    0,
  );
});

test("sign-in is refused if neither Redis nor PostgreSQL can count attempts", async () => {
  const broken = createAuthRateLimiter({
    redis: redisDown,
    fallback: {
      bump: () => Promise.reject(new Error("down")),
      read: () => Promise.reject(new Error("down")),
      remove: () => Promise.reject(new Error("down")),
    },
  });
  await expect(
    broken.checkAndConsumeAttempt({ scope: "client", ip: "203.0.113.3", email: "a@b.com" }),
  ).rejects.toMatchObject({ status: 503, code: "rate_limiter_unavailable" });
});

test("symptom: a third-party sign-in failed while Redis was down", async () => {
  const payload = {
    provider: "github" as const,
    codeVerifier: "verifier",
    cookieNonceHash: "hash",
    googleNonce: "nonce",
    returnTo: "/",
    referralCode: null,
    redirectUri: "http://localhost/callback",
  };
  const store = createOAuthStateStore({
    redis: redisDown,
    redisKeyPrefix: "stg_auth",
    fallback: createAuthFallbackStore(infra.consoleDb),
  });
  await store.set("state-1", payload, 60);
  expect(await store.consume("state-1")).toEqual(payload);
  expect(await store.consume("state-1")).toBeNull();
});

test("symptom: Redis loss blocked sign-in or reset the daily signup bonus limit", async () => {
  const { port } = new URL(infra.redisUrl);
  const proxy = Bun.listen<{ upstream: Bun.Socket | null; early: Buffer[] }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      async open(client) {
        client.data = { upstream: null, early: [] };
        const upstream = await Bun.connect({
          hostname: "127.0.0.1",
          port: Number(port),
          socket: { data: (_, chunk) => void client.write(chunk), close: () => void client.end() },
        });
        for (const chunk of client.data.early) upstream.write(chunk);
        client.data.upstream = upstream;
      },
      data(client, chunk) {
        if (client.data.upstream) client.data.upstream.write(chunk);
        else client.data.early.push(Buffer.from(chunk));
      },
      close: (client) => void client.data.upstream?.end(),
    },
  });
  const origin = "http://127.0.0.1:18092";
  const apps = createConsoleApps({
    db: infra.consoleDb,
    config: loadConsoleConfig({
      DATABASE_URL: infra.databaseUrl,
      REDIS_URL: `redis://127.0.0.1:${proxy.port}`,
      REDIS_KEY_PREFIX: "stg_auth_live",
      ENCRYPTION_KEYS: `v1:${"0123456789abcdef".repeat(4)}`,
      KEY_PEPPER: "auth-fallback-pepper",
      INSECURE_LOCAL_DEV: "1",
      CLIENT_ORIGIN: origin,
      ADMIN_ORIGIN: "http://127.0.0.1:18093",
    }),
  });
  await apps.start();
  const post = async (path: string, email: string, password: string) =>
    (
      await apps.clientApp.request(`${origin}/api/v1/auth/${path}`, {
        method: "POST",
        headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
        body: JSON.stringify({
          email,
          password,
          ...(path === "register" ? { name: "Owner" } : {}),
        }),
      })
    ).status;
  try {
    await infra.db`
      INSERT INTO public.platform_settings (key, value) VALUES
        ('signup_bonus_usd_atoms', '"5000"'::jsonb),
        ('signup_bonus_requires_verified_email', 'false'::jsonb),
        ('signup_bonus_ip_daily_limit', '1'::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `;
    const grants = () =>
      infra.db`SELECT id FROM public.wallet_grants WHERE source = 'SIGNUP_BONUS'`;
    expect(await post("register", "before@example.com", "Correct-Horse-1")).toBe(201);
    expect(await grants()).toHaveLength(1);
    proxy.stop(true);
    expect(await post("register", "after@example.com", "Correct-Horse-1")).toBe(201);
    expect(await post("login", "before@example.com", "Correct-Horse-1")).toBe(200);
    expect(await post("login", "before@example.com", "Wrong-Horse-1")).toBe(401);
    const [row] = await infra.db<{ rows: number }[]>`
      SELECT count(*)::int AS rows FROM public.auth_fallback_states
      WHERE key LIKE 'stg_auth_live:%'
    `;
    expect(row!.rows).toBeGreaterThan(0);
    expect(await grants(), "Redis loss must not reset the daily signup credit limit").toHaveLength(
      1,
    );
  } finally {
    proxy.stop(true);
    await apps.close();
  }
}, 30_000);

test.each([1, 3, 8])(
  "shared fallback survives %i store replacements without a Redis client",
  async (count) => {
    const make = () =>
      createOAuthStateStore({
        redis: null,
        redisKeyPrefix: "no_client",
        fallback: createAuthFallbackStore(infra.consoleDb),
      });
    const payload = {
      provider: "github" as const,
      codeVerifier: "v",
      cookieNonceHash: "n",
      googleNonce: "g",
      returnTo: "/",
      referralCode: null,
      redirectUri: "http://localhost/callback",
    };
    const initial = make();
    await initial.set("state-" + count, payload, 60);
    await initial.close();
    const readers = Array.from({ length: count }, make);
    try {
      const results = await Promise.all(readers.map((store) => store.consume("state-" + count)));
      expect(results.filter(Boolean)).toEqual([payload]);
    } finally {
      await Promise.all(readers.map((store) => store.close()));
    }
  },
);
