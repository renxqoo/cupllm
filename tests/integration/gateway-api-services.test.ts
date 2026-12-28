import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createRedisQuotaGuard, creditTopup, type QuotaGuard } from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { encryptWithKeyring, parseEncryptionKeyring, verifier } from "@gateway/runtime";
import {
  createGatewayApp,
  loadGatewayConfig,
  type GatewayInstance,
} from "../../apps/gateway/src/index.ts";
import { seedBillingOrg, startIsolatedPgRedis, waitFor } from "./v6-test-infra.ts";

const ENCRYPTION_KEYS = "v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const KEY_PEPPER = "api-services-pepper";
const REDIS_KEY_PREFIX = "stg_services";
const TOPUP = 1_000_000_000n;
const PRICE = 2_500_000n;

let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>> | undefined;
let quotaGuard: QuotaGuard | undefined;
let gateway: GatewayInstance | undefined;
let gatewayServer: ReturnType<typeof Bun.serve> | undefined;
let upstreamServer: ReturnType<typeof Bun.serve> | undefined;
let organizations = 0;
let received: { path: string; authorization: string | null }[] = [];

async function seedService(slug: string, enabled: boolean, paths: string[]) {
  const { db } = infra!;
  const [serviceId, channelId, keyId] = [fastUuidV7(), fastUuidV7(), fastUuidV7()];
  await db`INSERT INTO public.api_services (id, slug, name, enabled) VALUES (${serviceId}::uuid, ${slug}, ${slug}, ${enabled})`;
  await db`
    INSERT INTO public.channels (id, name, provider_preset, base_url, routing_policy, cost_multiplier_bps, priority, weight)
    VALUES (${channelId}::uuid, ${slug}, 'http_api', ${`http://127.0.0.1:${upstreamServer!.port}/v2`}, '{}'::jsonb, 10000, 100, 100)
  `;
  const secret = encryptWithKeyring(
    "upstream-secret",
    parseEncryptionKeyring(ENCRYPTION_KEYS),
    `channel_key:${channelId}:${keyId}`,
  );
  await db`
    INSERT INTO public.channel_keys (id, channel_id, label, encrypted_secret, secret_hint, weight)
    VALUES (${keyId}::uuid, ${channelId}::uuid, 'primary', ${secret}, '...ret', 100)
  `;
  await db`INSERT INTO public.api_service_channels (service_id, channel_id) VALUES (${serviceId}::uuid, ${channelId}::uuid)`;
  for (const path of paths) {
    const modelId = fastUuidV7();
    const publicId = `service:${slug}:GET ${path}`;
    await db`
      INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, allowed_operations, context_window, max_output_tokens, kind)
      VALUES (${modelId}::uuid, ${publicId}, ${publicId}, 'http_api', ARRAY['service'], ARRAY['services'], 1, 1, 'service')
    `;
    await db`
      INSERT INTO public.api_service_endpoints (model_id, service_id, method, path)
      VALUES (${modelId}::uuid, ${serviceId}::uuid, 'GET', ${path})
    `;
    await db`
      INSERT INTO public.price_versions (id, model_id, operation, side, currency, basis, rates, ceilings, pricing_spec, version, effective_from, source, source_digest)
      VALUES (${fastUuidV7()}::uuid, ${modelId}::uuid, '*', 'CUSTOMER', 'USD', 'REQUEST_COMPLETION',
        ${db.json({ requests: { numerator: String(PRICE), denominator: "1" } })}, ${db.json({ requests: "1" })}, '{}'::jsonb,
        1, now() - INTERVAL '1 hour', 'MANUAL', ${new Bun.CryptoHasher("sha256").update(modelId).digest("hex")})
    `;
  }
}

async function seedCustomer(allowedModels?: string[]) {
  const { db } = infra!;
  const { orgId, keyId } = await seedBillingOrg(db, ++organizations, "USD");
  const rawKey = `sk-services-${organizations}-${crypto.randomUUID()}`;
  await db`
    UPDATE public.api_keys
    SET key_hash = ${verifier(rawKey, KEY_PEPPER)}, allowed_models = ${allowedModels ? db.array(allowedModels, "TEXT") : null}
    WHERE id = ${keyId}::uuid
  `;
  await creditTopup(db, quotaGuard!, {
    organizationId: orgId,
    cashAtoms: TOPUP,
    idempotencyKey: `topup-${orgId}`,
  });
  return { orgId, rawKey };
}

const call = (rawKey: string, path: string) =>
  fetch(`http://127.0.0.1:${gatewayServer!.port}${path}`, {
    headers: { authorization: `Bearer ${rawKey}` },
  });

async function cash(orgId: string): Promise<bigint> {
  const [row] = await infra!.db<{ cash: string }[]>`
    SELECT cash_atoms::text AS cash FROM public.wallets WHERE organization_id = ${orgId}::uuid
  `;
  return BigInt(row!.cash);
}

beforeAll(async () => {
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-services-",
    pgUser: "services_pg",
    dbName: "stg_services",
  });
  const { databaseUrl, redisUrl } = infra;
  quotaGuard = createRedisQuotaGuard(redisUrl, {
    keyPrefix: REDIS_KEY_PREFIX,
    defaultGwId: "gw-services",
  });
  await waitFor(async () => ((await quotaGuard!.ping()) ? true : null));
  upstreamServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      received.push({
        path: pathname + search,
        authorization: request.headers.get("authorization"),
      });
      if (pathname.endsWith("/missing")) return Response.json({ why: "gone" }, { status: 404 });
      return Response.json({ name: "Cup Ltd" });
    },
  });
  await seedService("company-data", true, ["/company/{id}", "/list"]);
  await seedService("switched-off", false, ["/list"]);
  gateway = createGatewayApp({
    db: infra.gatewayDb,
    quotaGuard,
    config: loadGatewayConfig({
      DATABASE_URL: databaseUrl,
      REDIS_URL: redisUrl,
      REDIS_KEY_PREFIX,
      ENCRYPTION_KEYS,
      KEY_PEPPER,
      ALLOW_PRIVATE_UPSTREAM: "1",
      GATEWAY_INSTANCE_ID: "gw-services",
      INFERENCE_LOG_MODE: "full",
    }),
  });
  await gateway.start();
  gatewayServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: gateway.app.fetch });
}, 60_000);

beforeEach(() => {
  received = [];
});

afterAll(async () => {
  gatewayServer?.stop(true);
  await gateway?.close().catch(() => undefined);
  upstreamServer?.stop(true);
  await quotaGuard?.close().catch(() => undefined);
  await infra?.stop();
});

test("a service call is forwarded with the channel key, charged once and logged", async () => {
  const { orgId, rawKey } = await seedCustomer();
  const response = await call(rawKey, "/v1/services/company-data/company/42?full=1");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ name: "Cup Ltd" });
  expect(received).toEqual([
    { path: "/v2/company/42?full=1", authorization: "Bearer upstream-secret" },
  ]);
  await gateway!.deps.settlementBatcher.drain();
  expect(await cash(orgId)).toBe(TOPUP - PRICE);
  const logs = await waitFor(async () => {
    const rows = await infra!.db<{ operation: string; http_status: number }[]>`
      SELECT operation, http_status FROM public.inference_request_logs WHERE organization_id = ${orgId}::uuid
    `;
    return rows.length > 0 ? [...rows] : null;
  });
  expect(logs).toEqual([{ operation: "services", http_status: 200 }]);
});

test("an upstream error keeps its status and costs nothing", async () => {
  const { orgId, rawKey } = await seedCustomer();
  const response = await call(rawKey, "/v1/services/company-data/company/missing");
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ why: "gone" });
  expect(received).toHaveLength(1);
  expect(await cash(orgId)).toBe(TOPUP);
});

test("an API key limited to one endpoint cannot call another", async () => {
  const { rawKey } = await seedCustomer(["service:company-data:GET /list"]);
  expect((await call(rawKey, "/v1/services/company-data/list")).status).toBe(200);
  expect((await call(rawKey, "/v1/services/company-data/company/42")).status).toBe(403);
  expect(received).toHaveLength(1);
});

test("a disabled service cannot be called", async () => {
  const { rawKey } = await seedCustomer();
  expect((await call(rawKey, "/v1/services/switched-off/list")).status).toBe(404);
  expect(received).toHaveLength(0);
});

test("service endpoints are not models", async () => {
  const { rawKey } = await seedCustomer();
  const listed = (await (await call(rawKey, "/v1/models")).json()) as { data: { id: string }[] };
  expect(listed.data).toEqual([]);
  const chat = await fetch(`http://127.0.0.1:${gatewayServer!.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "service:company-data:GET /list",
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  expect(chat.status).toBe(404);
  expect(received).toHaveLength(0);
});
