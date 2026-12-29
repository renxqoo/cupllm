import { expect } from "bun:test";
import {
  auditBillingConservation,
  createRedisQuotaGuard,
  creditTopup,
  grantCredit,
  type QuotaGuard,
} from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { encryptWithKeyring, parseEncryptionKeyring, verifier } from "@gateway/runtime";
import {
  createGatewayApp,
  loadGatewayConfig,
  type GatewayInstance,
} from "../../apps/gateway/src/index.ts";
import {
  seedBillingOrg,
  seedModelPriceVersions,
  startIsolatedPgRedis,
  waitFor,
} from "./v6-test-infra.ts";

export type Json = ReturnType<typeof JSON.parse>;
export type UpstreamCall = {
  readonly body: Json;
  readonly key: string | null;
  readonly path: string;
};

const ENCRYPTION_KEYS = "v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const KEY_PEPPER = "accuracy-pepper";
const REDIS_KEY_PREFIX = "stg_accuracy";
export const USD = 1_000_000_000n;
export const ANSWER = "This is a complete answer with a reasonable number of words in it.";

const CUSTOMER_RATES = { input: "3", output: "15", cache_read: "0.3" };
const SUPPLIER_RATES = { input: "2", output: "10", cache_read: "0.2" };
const CACHE_WRITE_RATES = {
  customer: { cache_write_5m: "3.75", cache_write_1h: "6" },
  supplier: { cache_write_5m: "2.5", cache_write_1h: "4" },
};

export type ModelSeed = {
  readonly name: string;
  readonly preset: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly keys?: number;
  readonly channels?: number;
  readonly maxAttempts?: number;
  readonly supplierCurrency?: string;
  readonly customerRates?: Partial<typeof CUSTOMER_RATES>;
};

export type ChargeRow = {
  readonly input: string;
  readonly cached: string;
  readonly output: string;
  readonly customer: string;
  readonly supplier: string;
  readonly supplierUsd: string;
  readonly status: string;
  readonly errorCode: string | null;
  readonly snapshot: Json;
};

export function chatAnswer(usage: Json | null, init: { type?: string; content?: string } = {}) {
  return new Response(
    JSON.stringify({
      id: "c",
      object: "chat.completion",
      created: 1,
      model: "m",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: init.content ?? ANSWER },
          finish_reason: "stop",
        },
      ],
      ...(usage ? { usage } : {}),
    }),
    { headers: { "content-type": init.type ?? "application/json" } },
  );
}

export function chatStream(usage: Json | null, content = ANSWER) {
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", content } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ...(usage ? [{ choices: [], usage }] : []),
  ];
  return new Response(
    `${chunks
      .map(
        (chunk) =>
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", ...chunk })}\n\n`,
      )
      .join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

export async function startBillingAccuracyFixture(
  models: readonly ModelSeed[],
  env: Record<string, string> = {},
) {
  const infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-accuracy-",
    pgUser: "accuracy_pg",
    dbName: "stg_accuracy",
  });
  const { db } = infra;
  const quotaGuard: QuotaGuard = createRedisQuotaGuard(infra.redisUrl, {
    keyPrefix: REDIS_KEY_PREFIX,
    defaultGwId: "gw-accuracy",
  });
  await waitFor(async () => ((await quotaGuard.ping()) ? true : null));

  const upstream = {
    calls: [] as UpstreamCall[],
    reply: (_call: UpstreamCall): Response | Promise<Response> => chatAnswer(null),
  };
  const upstreamServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request) {
      const call = {
        body: (await request.json()) as Json,
        key: request.headers.get("authorization") ?? request.headers.get("x-api-key"),
        path: new URL(request.url).pathname,
      };
      upstream.calls.push(call);
      return upstream.reply(call);
    },
  });

  const modelIds = new Map<string, string>();
  for (const seed of models) {
    const modelId = fastUuidV7();
    const contextWindow = seed.contextWindow ?? 1_000_000;
    const maxOutputTokens = seed.maxOutputTokens ?? 8_192;
    const writes = seed.preset === "anthropic";
    modelIds.set(seed.name, modelId);
    await db`
      INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, context_window, max_output_tokens)
      VALUES (${modelId}::uuid, ${seed.name}, ${seed.name}, ${seed.preset}, ARRAY['chat'], ${contextWindow}, ${maxOutputTokens})
    `;
    for (let channel = 0; channel < (seed.channels ?? 1); channel++) {
      const channelId = fastUuidV7();
      await db`
        INSERT INTO public.channels (id, name, provider_preset, base_url, routing_policy, cost_multiplier_bps, priority, weight)
        VALUES (${channelId}::uuid, ${`${seed.name}-${channel}`}, ${seed.preset}, ${`http://127.0.0.1:${upstreamServer.port}`}, '{}'::jsonb, 10000, 100, 100)
      `;
      for (let index = 0; index < (seed.keys ?? 1); index++) {
        const keyId = fastUuidV7();
        const secret = encryptWithKeyring(
          `sk-${seed.name}-${index}`,
          parseEncryptionKeyring(ENCRYPTION_KEYS),
          `channel_key:${channelId}:${keyId}`,
        );
        await db`
          INSERT INTO public.channel_keys (id, channel_id, label, encrypted_secret, secret_hint, weight)
          VALUES (${keyId}::uuid, ${channelId}::uuid, ${`k${index}`}, ${secret}, 'hint', 100)
        `;
      }
      await db`
        INSERT INTO public.model_routes (id, model_id, channel_id, upstream_model_id, priority, weight, retry_policy)
        VALUES (${fastUuidV7()}::uuid, ${modelId}::uuid, ${channelId}::uuid, ${seed.name}, 100, 100, ${db.json(seed.maxAttempts ? { max_attempts: seed.maxAttempts } : {})})
      `;
    }
    await seedModelPriceVersions(db, {
      modelId,
      contextWindow,
      maxOutputTokens,
      customerRatesUsd: {
        ...CUSTOMER_RATES,
        ...(writes ? CACHE_WRITE_RATES.customer : {}),
        ...seed.customerRates,
      },
      supplierRatesUsd: { ...SUPPLIER_RATES, ...(writes ? CACHE_WRITE_RATES.supplier : {}) },
    });
  }

  for (const { name, supplierCurrency } of models)
    if (supplierCurrency)
      await db`
        UPDATE public.price_versions SET currency = ${supplierCurrency}
        WHERE side = 'SUPPLIER' AND model_id = ${modelIds.get(name)!}::uuid
      `;

  const gateways: { app: GatewayInstance; server: ReturnType<typeof Bun.serve> }[] = [];
  const startGateway = async (
    instanceId = "gw-accuracy",
    overrides: Record<string, string> = {},
  ) => {
    const app = createGatewayApp({
      db: infra.gatewayDb,
      quotaGuard,
      config: loadGatewayConfig({
        DATABASE_URL: infra.databaseUrl,
        REDIS_URL: infra.redisUrl,
        REDIS_KEY_PREFIX,
        ENCRYPTION_KEYS,
        KEY_PEPPER,
        ALLOW_PRIVATE_UPSTREAM: "1",
        GATEWAY_INSTANCE_ID: instanceId,
        ...env,
        ...overrides,
      }),
    });
    await app.start();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 60,
      fetch: app.app.fetch,
    });
    gateways.push({ app, server });
    return `http://127.0.0.1:${server.port}`;
  };
  const baseUrl = await startGateway();
  let customers = 0;

  const seedCustomer = async (cashAtoms = USD) => {
    const { orgId, keyId } = await seedBillingOrg(db, ++customers, "USD");
    const rawKey = `sk-accuracy-${customers}-${crypto.randomUUID()}`;
    await db`UPDATE public.api_keys SET key_hash = ${verifier(rawKey, KEY_PEPPER)} WHERE id = ${keyId}::uuid`;
    await db`UPDATE public.organizations SET max_concurrency = 1000 WHERE id = ${orgId}::uuid`;
    await creditTopup(db, quotaGuard, {
      organizationId: orgId,
      cashAtoms,
      idempotencyKey: `topup-${orgId}`,
    });
    return { orgId, keyId, rawKey };
  };

  const seedUnpaidCustomer = async (grantAtoms: bigint) => {
    const { orgId, keyId } = await seedBillingOrg(db, ++customers, "USD");
    const rawKey = `sk-accuracy-${customers}-${crypto.randomUUID()}`;
    await db`UPDATE public.api_keys SET key_hash = ${verifier(rawKey, KEY_PEPPER)} WHERE id = ${keyId}::uuid`;
    await grantCredit(db, quotaGuard, {
      organizationId: orgId,
      source: "SIGNUP_BONUS",
      amountAtoms: grantAtoms,
      idempotencyKey: `signup-${orgId}`,
    });
    return { orgId, keyId, rawKey };
  };

  const setSetting = async (key: string, value: unknown) => {
    await db`
      INSERT INTO public.platform_settings (key, value) VALUES (${key}, ${db.json(value)})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `;
  };

  const send = (
    rawKey: string,
    body: Json,
    init: { path?: string; signal?: AbortSignal; baseUrl?: string } = {},
  ) =>
    fetch(`${init.baseUrl ?? baseUrl}${init.path ?? "/v1/chat/completions"}`, {
      method: "POST",
      headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(init.signal ? { signal: init.signal } : {}),
    });

  const charges = async (orgId: string) =>
    db<ChargeRow[]>`
      SELECT uc.input_tokens::text AS input, uc.cache_read_tokens::text AS cached,
        uc.output_tokens::text AS output, uc.customer_cost_atoms::text AS customer,
        uc.supplier_cost_atoms::text AS supplier, uc.supplier_cost_usd_atoms::text AS "supplierUsd",
        uc.status, uc.error_code AS "errorCode",
        coalesce(ps.snapshot, uc.pricing_snapshot) AS snapshot
      FROM public.usage_charges uc
      LEFT JOIN public.pricing_snapshots ps ON ps.id = uc.pricing_snapshot_id
      WHERE uc.organization_id = ${orgId}::uuid ORDER BY uc.created_at
    `;

  const cash = async (orgId: string) => {
    const [row] = await db<{ cash: string }[]>`
      SELECT cash_atoms::text AS cash FROM public.wallets WHERE organization_id = ${orgId}::uuid
    `;
    return BigInt(row!.cash);
  };

  const chargesOnceSettled = (orgId: string, count = 1) =>
    waitFor(async () => {
      const rows = await charges(orgId);
      const state = await quotaGuard.inspectOrgState(orgId);
      return rows.length >= count && state?.reservedAtoms === 0n ? rows : null;
    });

  const drain = async () => {
    await Promise.all(gateways.map(({ app }) => app.deps.settlementBatcher.drain()));
  };

  const expectBooksBalanced = async () => {
    await drain();
    expect([...(await db`SELECT request_id FROM public.pending_settlements LIMIT 1`)]).toEqual([]);
    const redis = new Bun.RedisClient(infra.redisUrl);
    try {
      expect(await redis.send("HKEYS", [`${REDIS_KEY_PREFIX}:settlements:pending`])).toEqual([]);
    } finally {
      redis.close();
    }
    const report = await auditBillingConservation(db, quotaGuard);
    expect(report.violations).toEqual([]);
  };

  const metric = async (name: string) => {
    const pages = await Promise.all(
      gateways.map(async ({ app }) =>
        (await app.app.fetch(new Request("http://gw.local/metrics"))).text(),
      ),
    );
    const lines = pages.flatMap((page) => page.split("\n")).filter((line) => line.startsWith(name));
    return lines.reduce((sum, line) => sum + Number(line.slice(line.lastIndexOf(" ") + 1)), 0);
  };

  const stop = async () => {
    for (const { app, server } of gateways) {
      await server.stop(true);
      await app.close();
    }
    await upstreamServer.stop(true);
    await quotaGuard.close();
    await infra.stop();
  };

  return {
    baseUrl,
    db,
    infra,
    quotaGuard,
    upstream,
    modelIds,
    seedCustomer,
    seedUnpaidCustomer,
    setSetting,
    send,
    charges,
    chargesOnceSettled,
    cash,
    drain,
    expectBooksBalanced,
    metric,
    startGateway,
    stop,
  };
}

export type BillingAccuracyFixture = Awaited<ReturnType<typeof startBillingAccuracyFixture>>;
