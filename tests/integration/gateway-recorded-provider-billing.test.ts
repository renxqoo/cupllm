import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  auditBillingConservation,
  createRedisQuotaGuard,
  creditTopup,
  type QuotaGuard,
} from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { encryptWithKeyring, parseEncryptionKeyring, verifier } from "@gateway/runtime";
import { join } from "node:path";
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

type Json = ReturnType<typeof JSON.parse>;

const FIXTURES = join(import.meta.dir, "../fixtures/provider-billing");
const ENCRYPTION_KEYS = "v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const KEY_PEPPER = "recorded-billing-pepper";
const REDIS_KEY_PREFIX = "stg_recorded";

const recordings = [
  {
    provider: "deepseek",
    model: "deepseek-flash",
    cancelledCharge: {
      input_tokens: "122",
      cache_read_tokens: "0",
      output_tokens: "163",
      customer_cost_atoms: "116100",
      supplier_cost_usd_atoms: "108360",
    },
    customerRates: { input: "0.15", output: "0.60", cache_read: "0.003" },
    supplierRates: { input: "0.14", output: "0.56", cache_read: "0.002" },
    charge: {
      input_tokens: "126",
      cache_read_tokens: "0",
      output_tokens: "422",
      reasoning_tokens: "102",
      customer_cost_atoms: "272100",
      supplier_cost_usd_atoms: "253960",
    },
  },
  {
    provider: "minimax",
    model: "MiniMax-M3.1-Flash",
    cancelledCharge: {
      input_tokens: "122",
      cache_read_tokens: "0",
      output_tokens: "87",
      customer_cost_atoms: "470000",
      supplier_cost_usd_atoms: "376000",
    },
    customerRates: { input: "1.00", output: "4.00", cache_read: "0.10" },
    supplierRates: { input: "0.80", output: "3.20", cache_read: "0.08" },
    charge: {
      input_tokens: "42",
      cache_read_tokens: "256",
      output_tokens: "371",
      reasoning_tokens: "49",
      customer_cost_atoms: "1551600",
      supplier_cost_usd_atoms: "1241280",
    },
  },
] as const;

type Recording = (typeof recordings)[number];

let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>> | undefined;
let quotaGuard: QuotaGuard | undefined;
let gateway: GatewayInstance | undefined;
let gatewayServer: ReturnType<typeof Bun.serve> | undefined;
let upstreamServer: ReturnType<typeof Bun.serve> | undefined;
let conversations: Json;

const upstream = {
  requests: [] as Json[],
  closed: 0,
  recording: "",
  holdOpen: false,
};

function replay(): Response {
  const { recording, holdOpen } = upstream;
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(await Bun.file(join(FIXTURES, recording)).bytes());
        if (!holdOpen) controller.close();
      },
      cancel() {
        upstream.closed += 1;
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function readStream(sse: string) {
  const frames: Json[] = sse
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)));
  const collect = (field: string) =>
    frames.map((frame) => frame.choices?.[0]?.delta?.[field] ?? "").join("");
  return { text: collect("content"), reasoning: collect("reasoning_content") };
}

async function seedModel({ provider, model, customerRates, supplierRates }: Recording) {
  const { db } = infra!;
  const [modelId, channelId, keyId] = [fastUuidV7(), fastUuidV7(), fastUuidV7()];
  await db`
    INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, context_window, max_output_tokens)
    VALUES (${modelId}::uuid, ${model}, ${model}, ${provider}, ARRAY['chat'], 128000, 8192)
  `;
  await db`
    INSERT INTO public.channels (id, name, provider_preset, base_url, routing_policy, cost_multiplier_bps, priority, weight)
    VALUES (${channelId}::uuid, ${provider}, ${provider}, ${`http://127.0.0.1:${upstreamServer!.port}`}, '{}'::jsonb, 10000, 100, 100)
  `;
  const secret = encryptWithKeyring(
    "sk-recorded",
    parseEncryptionKeyring(ENCRYPTION_KEYS),
    `channel_key:${channelId}:${keyId}`,
  );
  await db`
    INSERT INTO public.channel_keys (id, channel_id, label, encrypted_secret, secret_hint, weight)
    VALUES (${keyId}::uuid, ${channelId}::uuid, 'primary', ${secret}, '...rded', 100)
  `;
  await db`
    INSERT INTO public.model_routes (id, model_id, channel_id, upstream_model_id, priority, weight)
    VALUES (${fastUuidV7()}::uuid, ${modelId}::uuid, ${channelId}::uuid, ${model}, 100, 100)
  `;
  await seedModelPriceVersions(db, {
    modelId,
    customerRatesUsd: customerRates,
    supplierRatesUsd: supplierRates,
  });
}

let organizations = 0;

async function seedCustomer() {
  const { db } = infra!;
  const { orgId, keyId } = await seedBillingOrg(db, ++organizations, "USD");
  const rawKey = `sk-recorded-${organizations}-${crypto.randomUUID()}`;
  await db`UPDATE public.api_keys SET key_hash = ${verifier(rawKey, KEY_PEPPER)} WHERE id = ${keyId}::uuid`;
  await creditTopup(db, quotaGuard!, {
    organizationId: orgId,
    cashAtoms: 1_000_000_000n,
    idempotencyKey: `topup-${orgId}`,
  });
  return { orgId, rawKey };
}

function send(rawKey: string, path: string, body: Json, signal?: AbortSignal): Promise<Response> {
  return fetch(`http://127.0.0.1:${gatewayServer!.port}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

function settledCharge(orgId: string): Promise<Json> {
  return waitFor(async () => {
    const charges = await infra!.db<Json[]>`
      SELECT input_tokens::text, cache_read_tokens::text, output_tokens::text, reasoning_tokens::text,
        customer_cost_atoms::text, supplier_cost_usd_atoms::text, status, error_code
      FROM public.usage_charges WHERE organization_id = ${orgId}::uuid
    `;
    expect(charges.length).toBeLessThanOrEqual(1);
    return charges[0];
  });
}

async function expectReleasedAndConserved(orgId: string) {
  await waitFor(async () =>
    (await quotaGuard!.inspectOrgState(orgId))?.reservedAtoms === 0n ? true : null,
  );
  expect((await auditBillingConservation(infra!.db, quotaGuard!)).violations).toEqual([]);
}

function startReplay(recording: string, holdOpen = false) {
  Object.assign(upstream, { requests: [], closed: 0, recording, holdOpen });
}

beforeAll(async () => {
  conversations = await Bun.file(join(FIXTURES, "conversations.json")).json();
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-recorded-",
    pgUser: "recorded_pg",
    dbName: "stg_recorded",
  });
  const { databaseUrl, redisUrl } = infra;
  quotaGuard = createRedisQuotaGuard(redisUrl, {
    keyPrefix: REDIS_KEY_PREFIX,
    defaultGwId: "gw-recorded",
  });
  await waitFor(async () => ((await quotaGuard!.ping()) ? true : null));
  upstreamServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      upstream.requests.push({
        path: new URL(request.url).pathname,
        body: await request.json(),
      });
      return replay();
    },
  });
  for (const recording of recordings) await seedModel(recording);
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
      ADAPTIVE_LOW_FLUSH_MS: "1",
      ADAPTIVE_HIGH_FLUSH_MS: "2",
      GATEWAY_INSTANCE_ID: "gw-recorded",
    }),
  });
  await gateway.start();
  gatewayServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: gateway.app.fetch });
}, 60_000);

afterAll(async () => {
  gatewayServer?.stop(true);
  await gateway?.close().catch(() => undefined);
  upstreamServer?.stop(true);
  await quotaGuard?.close().catch(() => undefined);
  await infra?.stop();
});

test.each([...recordings])(
  "$provider recorded Chat stream reaches the client intact and bills the reported usage",
  async (recording) => {
    const { provider, model, charge } = recording;
    const { messages } = conversations;
    const { request } = conversations[provider];
    const { orgId, rawKey } = await seedCustomer();
    startReplay(`${provider}.sse`);
    const recorded = readStream(await Bun.file(join(FIXTURES, `${provider}.sse`)).text());

    const response = await send(rawKey, "/v1/chat/completions", { ...request, messages });
    const received = await response.text();

    expect(response.status, received.slice(0, 400)).toBe(200);
    expect(recorded.text).toContain("40 | 北辰 | A17");
    expect(readStream(received)).toEqual(recorded);
    expect(received.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0].body).toMatchObject({
      model,
      messages,
      stream: true,
      max_tokens: 512,
    });
    expect(await settledCharge(orgId)).toMatchObject({ ...charge, status: "SETTLED" });
    await expectReleasedAndConserved(orgId);
  },
);

test.each([...recordings])(
  "$provider recorded stream converted for a Messages client bills the same amount",
  async ({ provider, model, charge }) => {
    const { orgId, rawKey } = await seedCustomer();
    startReplay(`${provider}.sse`);
    const recorded = readStream(await Bun.file(join(FIXTURES, `${provider}.sse`)).text());
    const [system, ...messages] = conversations.messages;

    const response = await send(rawKey, "/v1/messages", {
      model,
      system: system.content,
      messages,
      max_tokens: 512,
      stream: true,
    });
    const received = await response.text();

    expect(response.status, received.slice(0, 400)).toBe(200);
    const events: Json[] = received
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));
    const collect = (field: string) => events.map((event) => event.delta?.[field] ?? "").join("");
    expect({ text: collect("text"), reasoning: collect("thinking") }).toEqual(recorded);
    expect(events.at(-1).type).toBe("message_stop");
    expect(await settledCharge(orgId)).toMatchObject({ ...charge, status: "SETTLED" });
    await expectReleasedAndConserved(orgId);
  },
);

test.each([...recordings])(
  "$provider stream cancelled by the client closes the upstream and settles once",
  async ({ provider, cancelledCharge }) => {
    const { orgId, rawKey } = await seedCustomer();
    startReplay(`${provider}-cancelled.sse`, true);
    const controller = new AbortController();
    const response = await send(
      rawKey,
      "/v1/chat/completions",
      { ...conversations[provider].request, messages: conversations.messages },
      controller.signal,
    );
    expect(response.status).toBe(200);
    const delivered = await Bun.file(join(FIXTURES, `${provider}-cancelled.sse`)).text();
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (received.split("\n\n").length < delivered.trimEnd().split("\n\n").length + 1) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      received += decoder.decode(value, { stream: true });
    }
    expect(readStream(received)).toEqual(readStream(delivered));
    controller.abort();

    await waitFor(async () => (upstream.closed === 1 ? true : null));
    expect(await settledCharge(orgId)).toMatchObject({
      ...cancelledCharge,
      status: "SETTLED",
      error_code: "client_aborted",
    });
    expect(upstream.requests).toHaveLength(1);
    await expectReleasedAndConserved(orgId);
  },
);
