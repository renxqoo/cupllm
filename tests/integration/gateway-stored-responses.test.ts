import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createRedisQuotaGuard, creditTopup, type QuotaGuard } from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { encryptWithKeyring, parseEncryptionKeyring, verifier } from "@gateway/runtime";
import {
  createGatewayApp,
  loadGatewayConfig,
  type GatewayInstance,
} from "../../apps/gateway/src/index.ts";
import { deleteExpiredStoredResponses } from "../../apps/worker/src/stored-responses-job.ts";
import {
  seedBillingOrg,
  seedModelPriceVersions,
  startIsolatedPgRedis,
  waitFor,
} from "./v6-test-infra.ts";

type Json = ReturnType<typeof JSON.parse>;

const ENCRYPTION_KEYS = "v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const KEY_PEPPER = "stored-responses-pepper";
const REDIS_KEY_PREFIX = "stg_stored";
const CLAUDE = "stored-claude";
const OPENAI = "stored-openai";
const upstream = { requests: [] as Json[], claude: [] as Json[] };

let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>> | undefined;
let quotaGuard: QuotaGuard | undefined;
let gateway: GatewayInstance | undefined;
let gatewayServer: ReturnType<typeof Bun.serve> | undefined;
let upstreamServer: ReturnType<typeof Bun.serve> | undefined;
let organizations = 0;

const usage = { input_tokens: 10, output_tokens: 5 };
const claudeText = (text: string) => [{ type: "text", text }];

function claudeStream(content: Json[]): Response {
  const events = [
    {
      type: "message_start",
      message: { id: "msg_up", type: "message", role: "assistant", content: [], usage },
    },
    ...content.flatMap((block: Json, index: number) => [
      { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function answer(path: string, body: Json): Response {
  if (path.endsWith("/responses"))
    return Response.json({
      id: "resp_upstream",
      object: "response",
      created_at: 1,
      model: OPENAI,
      status: "completed",
      output: [
        { id: "rs_up", type: "reasoning", summary: [] },
        {
          id: "msg_up",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "openai says hi", annotations: [] }],
        },
      ],
      usage: { ...usage, total_tokens: 15 },
    });
  const content = upstream.claude.shift() ?? claudeText("claude says hi");
  if (body.stream) return claudeStream(content);
  return Response.json({
    id: "msg_up",
    type: "message",
    role: "assistant",
    model: CLAUDE,
    content,
    stop_reason: content.at(-1).type === "tool_use" ? "tool_use" : "end_turn",
    usage,
  });
}

async function seedModel(publicId: string, preset: "anthropic" | "openai") {
  const { db } = infra!;
  const [modelId, channelId, keyId] = [fastUuidV7(), fastUuidV7(), fastUuidV7()];
  await db`
    INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, context_window, max_output_tokens)
    VALUES (${modelId}::uuid, ${publicId}, ${publicId}, ${preset}, ARRAY['chat'], 128000, 8192)
  `;
  await db`
    INSERT INTO public.channels (id, name, provider_preset, base_url, routing_policy, cost_multiplier_bps, priority, weight)
    VALUES (${channelId}::uuid, ${publicId}, ${preset}, ${`http://127.0.0.1:${upstreamServer!.port}`}, '{}'::jsonb, 10000, 100, 100)
  `;
  const secret = encryptWithKeyring(
    "sk-upstream",
    parseEncryptionKeyring(ENCRYPTION_KEYS),
    `channel_key:${channelId}:${keyId}`,
  );
  await db`
    INSERT INTO public.channel_keys (id, channel_id, label, encrypted_secret, secret_hint, weight)
    VALUES (${keyId}::uuid, ${channelId}::uuid, 'primary', ${secret}, '...eam', 100)
  `;
  await db`
    INSERT INTO public.model_routes (id, model_id, channel_id, upstream_model_id, priority, weight)
    VALUES (${fastUuidV7()}::uuid, ${modelId}::uuid, ${channelId}::uuid, ${publicId}, 100, 100)
  `;
  const rates = { input: "1.00", output: "2.00", cache_read: "0.10" };
  await seedModelPriceVersions(db, { modelId, customerRatesUsd: rates, supplierRatesUsd: rates });
}

async function seedCustomer() {
  const { db } = infra!;
  const { orgId, keyId } = await seedBillingOrg(db, ++organizations, "USD");
  const rawKey = `sk-stored-${organizations}-${crypto.randomUUID()}`;
  await db`UPDATE public.api_keys SET key_hash = ${verifier(rawKey, KEY_PEPPER)} WHERE id = ${keyId}::uuid`;
  await creditTopup(db, quotaGuard!, {
    organizationId: orgId,
    cashAtoms: 1_000_000_000n,
    idempotencyKey: `topup-${orgId}`,
  });
  return { orgId, rawKey };
}

async function addMemberKey(orgId: string) {
  const { db } = infra!;
  const [userId, keyId] = [fastUuidV7(), fastUuidV7()];
  const rawKey = `sk-member-${crypto.randomUUID()}`;
  await db`INSERT INTO public.users (id, email, name) VALUES (${userId}::uuid, ${`${userId}@example.com`}, 'Member')`;
  await db`INSERT INTO public.org_members (organization_id, user_id, role) VALUES (${orgId}::uuid, ${userId}::uuid, 'MEMBER')`;
  await db`
    INSERT INTO public.enterprise_member_allocations (organization_id, user_id, currency, allocated_atoms)
    VALUES (${orgId}::uuid, ${userId}::uuid, 'USD', 1000000000)
  `;
  await db`
    INSERT INTO public.api_keys (id, organization_id, member_user_id, name, key_prefix, key_hash)
    VALUES (${keyId}::uuid, ${orgId}::uuid, ${userId}::uuid, 'Member', 'sk-member', ${verifier(rawKey, KEY_PEPPER)})
  `;
  return rawKey;
}

function call(rawKey: string, method: string, path: string, body?: Json): Promise<Response> {
  return fetch(`http://127.0.0.1:${gatewayServer!.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function respond(rawKey: string, body: Json, status = 200): Promise<Json> {
  const response = await call(rawKey, "POST", "/v1/responses", { model: CLAUDE, ...body });
  const json = (await response.json()) as Json;
  expect(response.status, JSON.stringify(json)).toBe(status);
  return json;
}

beforeAll(async () => {
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-stored-",
    pgUser: "stored_pg",
    dbName: "stg_stored",
  });
  const { databaseUrl, redisUrl } = infra;
  quotaGuard = createRedisQuotaGuard(redisUrl, {
    keyPrefix: REDIS_KEY_PREFIX,
    defaultGwId: "gw-stored",
  });
  await waitFor(async () => ((await quotaGuard!.ping()) ? true : null));
  upstreamServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const body = (await request.json()) as Json;
      upstream.requests.push(body);
      return answer(pathname, body);
    },
  });
  await seedModel(CLAUDE, "anthropic");
  await seedModel(OPENAI, "openai");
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
      MAX_BODY_BYTES: "8192",
      GATEWAY_INSTANCE_ID: "gw-stored",
    }),
  });
  await gateway.start();
  gatewayServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: gateway.app.fetch });
}, 60_000);

beforeEach(() => {
  upstream.requests = [];
  upstream.claude = [];
});

afterAll(async () => {
  gatewayServer?.stop(true);
  await gateway?.close().catch(() => undefined);
  upstreamServer?.stop(true);
  await quotaGuard?.close().catch(() => undefined);
  await infra?.stop();
});

test("previous_response_id carries a tool call and its result to a Claude upstream", async () => {
  const { orgId, rawKey } = await seedCustomer();
  const tools = [
    { type: "function", name: "lookup", parameters: { type: "object", properties: {} } },
  ];
  upstream.claude = [
    [{ type: "tool_use", id: "toolu_1", name: "lookup", input: { city: "Paris" } }],
    claudeText("It is sunny."),
  ];
  const first = await respond(rawKey, { input: "Weather in Paris?", tools });
  const call_id = first.output.find((item: Json) => item.type === "function_call").call_id;
  const second = await respond(rawKey, {
    previous_response_id: first.id,
    input: [{ type: "function_call_output", call_id, output: "sunny" }],
    tools,
  });

  expect(first.id).toMatch(/^resp_[0-9a-f]{32}$/);
  expect(second).toMatchObject({ previous_response_id: first.id, store: true });
  expect(upstream.requests[1]).not.toHaveProperty("previous_response_id");
  expect(upstream.requests[1].messages).toMatchObject([
    { role: "user", content: [{ type: "text", text: "Weather in Paris?" }] },
    {
      role: "assistant",
      content: [{ type: "tool_use", name: "lookup", input: { city: "Paris" } }],
    },
    { role: "user", content: [{ type: "tool_result", content: "sunny" }] },
  ]);
  const charges = await waitFor(async () => {
    const rows = await infra!.db<{ response_id: string }[]>`
      SELECT response_id FROM public.usage_charges
      WHERE organization_id = ${orgId}::uuid ORDER BY created_at
    `;
    return rows.length === 2 ? rows : null;
  });
  expect(charges.map((row) => row.response_id)).toEqual([first.id, second.id]);
});

test("a streamed response can be continued as soon as its final event arrives", async () => {
  const { rawKey } = await seedCustomer();
  upstream.claude = [claudeText("streamed answer")];
  const response = await call(rawKey, "POST", "/v1/responses", {
    model: CLAUDE,
    input: "stream please",
    stream: true,
  });
  const events: Json[] = (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
  const ids = new Set(events.flatMap((event) => event.response?.id ?? []));
  expect(ids.size).toBe(1);
  const final = events.at(-1);
  expect(final).toMatchObject({ type: "response.completed", response: { store: true } });

  await respond(rawKey, { previous_response_id: final.response.id, input: "and then?" });
  expect(JSON.stringify(upstream.requests[1].messages)).toContain("streamed answer");
});

test("a conversation can move from Claude to a native Responses upstream", async () => {
  const { rawKey } = await seedCustomer();
  const first = await respond(rawKey, { input: "hello" });
  const second = await respond(rawKey, {
    model: OPENAI,
    previous_response_id: first.id,
    input: "again",
    store: true,
  });
  expect(second.id).not.toBe("resp_upstream");
  const third = upstream.requests[1];
  expect(third).not.toHaveProperty("previous_response_id");
  expect(third.store).toBe(false);
  expect(third.input).toMatchObject([
    { role: "user", content: [{ type: "input_text", text: "hello" }] },
    { role: "assistant", content: [{ type: "output_text", text: "claude says hi" }] },
    { role: "user", content: [{ type: "input_text", text: "again" }] },
  ]);
  await respond(rawKey, { model: OPENAI, previous_response_id: second.id, input: "third" });
  const replayed: Json[] = upstream.requests[2].input;
  expect(replayed).toHaveLength(5);
  expect(replayed.some((item) => item.type === "reasoning" || item.id)).toBe(false);
});

test("stored responses can be read, listed and deleted, and deletion ends the conversation", async () => {
  const { rawKey } = await seedCustomer();
  const first = await respond(rawKey, { input: "one" });
  const second = await respond(rawKey, { previous_response_id: first.id, input: "two" });

  expect(await (await call(rawKey, "GET", `/v1/responses/${second.id}`)).json()).toEqual(second);
  const items = (await (
    await call(rawKey, "GET", `/v1/responses/${second.id}/input_items?order=asc&limit=2`)
  ).json()) as Json;
  expect(items).toMatchObject({
    object: "list",
    has_more: true,
    data: [{ content: [{ text: "one" }] }, { content: [{ text: "claude says hi" }] }],
  });
  const rest = (await (
    await call(
      rawKey,
      "GET",
      `/v1/responses/${second.id}/input_items?order=asc&after=${items.last_id}`,
    )
  ).json()) as Json;
  expect(rest).toMatchObject({ has_more: false, data: [{ content: [{ text: "two" }] }] });

  const deleted = await call(rawKey, "DELETE", `/v1/responses/${first.id}`);
  expect(await deleted.json()).toEqual({ id: first.id, object: "response", deleted: true });
  expect((await call(rawKey, "GET", `/v1/responses/${first.id}`)).status).toBe(404);
  const failure = await respond(rawKey, { previous_response_id: second.id, input: "x" }, 400);
  expect(failure.error.code).toBe("previous_response_not_found");
  expect(upstream.requests).toHaveLength(2);
});

test("store:false and zero-retention requests leave nothing behind", async () => {
  const { orgId, rawKey } = await seedCustomer();
  const unstored = await respond(rawKey, { input: "private", store: false });
  const zeroRetention = await call(rawKey, "POST", "/v1/responses", {
    model: CLAUDE,
    input: "private",
    provider: { zdr: true },
  });
  await zeroRetention.text();
  const [row] = await infra!.db<{ count: number }[]>`
    SELECT count(*)::int AS count FROM public.stored_responses WHERE organization_id = ${orgId}::uuid
  `;
  expect(row!.count).toBe(0);
  expect((await call(rawKey, "GET", `/v1/responses/${unstored.id}`)).status).toBe(404);
});

test("stored content is encrypted and invisible to other organizations and other members", async () => {
  const owner = await seedCustomer();
  const stranger = await seedCustomer();
  const member = await addMemberKey(owner.orgId);
  const secret = "the-launch-code-is-0451";
  const stored = await respond(owner.rawKey, { input: secret });

  const [row] = await infra!.db<{ payload: string }[]>`
    SELECT payload FROM public.stored_responses WHERE organization_id = ${owner.orgId}::uuid
  `;
  expect(row!.payload).toStartWith("v1:v1:");
  expect(Buffer.from(row!.payload.slice(6), "base64").toString("latin1")).not.toContain(secret);
  expect((await call(owner.rawKey, "GET", `/v1/responses/${stored.id}`)).status).toBe(200);
  for (const outsider of [stranger.rawKey, member]) {
    expect((await call(outsider, "GET", `/v1/responses/${stored.id}`)).status).toBe(404);
    expect((await call(outsider, "DELETE", `/v1/responses/${stored.id}`)).status).toBe(404);
    await respond(outsider, { previous_response_id: stored.id, input: "tell me" }, 400);
  }
  const own = await respond(member, { input: "mine" });
  const [channel] = await infra!.db<{ id: string; channel_id: string }[]>`
    SELECT id, channel_id FROM public.channel_keys LIMIT 1
  `;
  await infra!.db`
    INSERT INTO public.provider_files (organization_id, file_id, api_key_id, channel_id, channel_key_id)
    SELECT organization_id, 'file_colleague', id, ${channel!.channel_id}::uuid, ${channel!.id}::uuid
    FROM public.api_keys
    WHERE organization_id = ${owner.orgId}::uuid AND member_user_id IS NULL
  `;
  const input = [{ role: "user", content: [{ type: "input_file", file_id: "file_colleague" }] }];
  const borrowed = await call(member, "POST", "/v1/responses", { model: CLAUDE, input });
  expect(borrowed.status).toBe(404);
  expect((await call(member, "GET", `/v1/responses/${own.id}`)).status).toBe(200);
  expect((await call(owner.rawKey, "GET", `/v1/responses/${own.id}`)).status).toBe(200);
});

test("the worker removes expired responses and continuing renews the whole conversation", async () => {
  const { orgId, rawKey } = await seedCustomer();
  const { db } = infra!;
  const first = await respond(rawKey, { input: "one" });
  const other = await respond(rawKey, { input: "unrelated" });
  await db`
    UPDATE public.stored_responses SET created_at = now() - interval '29 days', expires_at = now() + interval '1 day'
    WHERE organization_id = ${orgId}::uuid
  `;
  const second = await respond(rawKey, { previous_response_id: first.id, input: "two" });
  await db`
    UPDATE public.stored_responses SET expires_at = expires_at - interval '2 days'
    WHERE organization_id = ${orgId}::uuid
  `;
  expect(await deleteExpiredStoredResponses(infra!.workerDb)).toBe(1);
  expect((await call(rawKey, "GET", `/v1/responses/${other.id}`)).status).toBe(404);
  await respond(rawKey, { previous_response_id: second.id, input: "three" });
});

test("counting input tokens includes the stored conversation", async () => {
  const { rawKey } = await seedCustomer();
  const long = "word ".repeat(400);
  const first = await respond(rawKey, { input: long });
  const count = async (body: Json) =>
    (
      (await (
        await call(rawKey, "POST", "/v1/responses/input_tokens", { model: CLAUDE, ...body })
      ).json()) as Json
    ).input_tokens;
  const alone = await count({ input: "next" });
  const continued = await count({ previous_response_id: first.id, input: "next" });
  expect(continued).toBeGreaterThan(alone + 200);
});

test.each(["conversation", "previous_response_id"] as const)(
  "property: %s history plus new UTF-8 input exceeding the request limit never reaches inference or token counting",
  async (field) => {
    const { rawKey } = await seedCustomer();
    const text = "杯".repeat(1600);
    const first =
      field === "conversation"
        ? ((await (
            await call(rawKey, "POST", "/v1/conversations", {
              items: [{ role: "user", content: text }],
            })
          ).json()) as Json)
        : await respond(rawKey, { input: text });
    expect(first.id).toBeString();
    for (const path of ["/v1/responses/input_tokens", "/v1/responses"]) {
      const request = (input: string) =>
        call(rawKey, "POST", path, {
          model: CLAUDE,
          [field]: first.id,
          input,
          store: false,
        });
      const before = upstream.requests.length;
      for (const input of ["a".repeat(3500), "界".repeat(1200)]) {
        const response = await request(input);
        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject({ error: { code: "conversation_too_large" } });
      }
      expect(upstream.requests).toHaveLength(before);
      const control = await request("ok");
      expect(control.status, await control.text()).toBe(200);
    }
  },
);
