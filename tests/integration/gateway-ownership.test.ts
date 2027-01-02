import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createRedisQuotaGuard, creditTopup, type QuotaGuard } from "@gateway/billing";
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

type Json = ReturnType<typeof JSON.parse>;

const ENCRYPTION_KEYS = "v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const KEY_PEPPER = "ownership-pepper";
const MODEL = "owned-model";
const channelId = fastUuidV7();
const channelKeyId = fastUuidV7();
let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>> | undefined;
let quotaGuard: QuotaGuard | undefined;
let gateway: GatewayInstance | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let upstreamServer: ReturnType<typeof Bun.serve> | undefined;
let organizations = 0;
let answer: () => Json;

const message = (text: string, annotations: Json[] = []) => ({
  id: "resp_up",
  object: "response",
  model: MODEL,
  status: "completed",
  output: [
    {
      id: "msg_up",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations }],
    },
  ],
  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
});

async function seedOrganization() {
  const { db } = infra!;
  const { orgId, keyId } = await seedBillingOrg(db, ++organizations, "USD");
  const rawKey = `sk-org-${crypto.randomUUID()}`;
  await db`UPDATE public.api_keys SET key_hash = ${verifier(rawKey, KEY_PEPPER)} WHERE id = ${keyId}::uuid`;
  await creditTopup(db, quotaGuard!, {
    organizationId: orgId,
    cashAtoms: 1_000_000_000n,
    idempotencyKey: `topup-${orgId}`,
  });
  return { orgId, rawKey };
}

async function addMember(orgId: string, role: "ADMIN" | "MEMBER") {
  const { db } = infra!;
  const [userId, keyId] = [fastUuidV7(), fastUuidV7()];
  const rawKey = `sk-member-${crypto.randomUUID()}`;
  await db`INSERT INTO public.users (id, email, name) VALUES (${userId}::uuid, ${`${userId}@example.com`}, 'Member')`;
  await db`INSERT INTO public.org_members (organization_id, user_id, role) VALUES (${orgId}::uuid, ${userId}::uuid, ${role})`;
  await db`
    INSERT INTO public.enterprise_member_allocations (organization_id, user_id, currency, allocated_atoms)
    VALUES (${orgId}::uuid, ${userId}::uuid, 'USD', 1000000000)
  `;
  await db`
    INSERT INTO public.api_keys (id, organization_id, member_user_id, name, key_prefix, key_hash)
    VALUES (${keyId}::uuid, ${orgId}::uuid, ${userId}::uuid, 'Member', 'sk-member', ${verifier(rawKey, KEY_PEPPER)})
  `;
  return { rawKey, keyId };
}

function call(rawKey: string, method: string, path: string, body?: Json): Promise<Response> {
  return fetch(`http://127.0.0.1:${server!.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function send(rawKey: string, method: string, path: string, body?: Json): Promise<Json> {
  const response = await call(rawKey, method, path, body);
  const json = await response.json();
  expect(response.status, JSON.stringify(json)).toBe(200);
  return json;
}

const readFile = (id: string) => [{ role: "user", content: [{ type: "input_file", file_id: id }] }];

beforeAll(async () => {
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-owner-",
    pgUser: "owner_pg",
    dbName: "stg_owner",
  });
  const { databaseUrl, redisUrl, db } = infra;
  quotaGuard = createRedisQuotaGuard(redisUrl, { keyPrefix: "stg_owner", defaultGwId: "gw-owner" });
  await waitFor(async () => ((await quotaGuard!.ping()) ? true : null));
  upstreamServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      request.method === "POST"
        ? Response.json(answer())
        : Response.json({ id: "file", filename: "notes.txt", bytes: 5, created_at: 1 }),
  });
  const modelId = fastUuidV7();
  await db`
    INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, context_window, max_output_tokens)
    VALUES (${modelId}::uuid, ${MODEL}, ${MODEL}, 'openai', ARRAY['chat'], 128000, 8192)
  `;
  await db`
    INSERT INTO public.channels (id, name, provider_preset, base_url, routing_policy, cost_multiplier_bps, priority, weight)
    VALUES (${channelId}::uuid, 'owned', 'openai', ${`http://127.0.0.1:${upstreamServer.port}`}, '{}'::jsonb, 10000, 100, 100)
  `;
  const secret = encryptWithKeyring(
    "sk-upstream",
    parseEncryptionKeyring(ENCRYPTION_KEYS),
    `channel_key:${channelId}:${channelKeyId}`,
  );
  await db`
    INSERT INTO public.channel_keys (id, channel_id, label, encrypted_secret, secret_hint, weight)
    VALUES (${channelKeyId}::uuid, ${channelId}::uuid, 'primary', ${secret}, '...eam', 100)
  `;
  await db`
    INSERT INTO public.model_routes (id, model_id, channel_id, upstream_model_id, priority, weight)
    VALUES (${fastUuidV7()}::uuid, ${modelId}::uuid, ${channelId}::uuid, ${MODEL}, 100, 100)
  `;
  const rates = { input: "1.00", output: "2.00" };
  await seedModelPriceVersions(db, { modelId, customerRatesUsd: rates, supplierRatesUsd: rates });
  await db`
    UPDATE public.price_versions
    SET
      rates = rates || ${{ code_interpreter_sessions: { numerator: "1000", denominator: "1" } }}::jsonb,
      ceilings = ceilings || ${{ code_interpreter_sessions: "1" }}::jsonb
  `;
  gateway = createGatewayApp({
    db: infra.gatewayDb,
    quotaGuard,
    config: loadGatewayConfig({
      DATABASE_URL: databaseUrl,
      REDIS_URL: redisUrl,
      REDIS_KEY_PREFIX: "stg_owner",
      ENCRYPTION_KEYS,
      KEY_PEPPER,
      ALLOW_PRIVATE_UPSTREAM: "1",
      GATEWAY_INSTANCE_ID: "gw-owner",
    }),
  });
  await gateway.start();
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: gateway.app.fetch });
}, 60_000);

beforeEach(() => {
  answer = () => message("hello");
});

afterAll(async () => {
  server?.stop(true);
  await gateway?.close().catch(() => undefined);
  upstreamServer?.stop(true);
  await quotaGuard?.close().catch(() => undefined);
  await infra?.stop();
}, 60_000);

test("every stored resource is visible to its organization's managers and creator only", async () => {
  const { db } = infra!;
  const { orgId, rawKey: organizationKey } = await seedOrganization();
  const [creator, colleague, admin, { rawKey: stranger }] = await Promise.all([
    addMember(orgId, "MEMBER"),
    addMember(orgId, "MEMBER"),
    addMember(orgId, "ADMIN"),
    seedOrganization(),
  ]);
  const response = await send(creator.rawKey, "POST", "/v1/responses", {
    model: MODEL,
    input: "x",
  });
  const conversation = await send(creator.rawKey, "POST", "/v1/conversations", {
    items: [{ role: "user", content: "secret" }],
  });
  const taskId = fastUuidV7();
  const fileId = `file_${crypto.randomUUID()}`;
  await db`
    INSERT INTO public.async_tasks (
      id, request_id, organization_id, api_key_id, channel_id, channel_key_id,
      model_public_id, operation, upstream_task_id, status, result_json, completed_at
    )
    VALUES (
      ${taskId}::uuid, ${fastUuidV7()}::uuid, ${orgId}::uuid, ${creator.keyId}::uuid,
      ${channelId}::uuid, ${channelKeyId}::uuid, ${MODEL}, 'videos', 'up-1', 'FAILED', '{}', now()
    )
  `;
  await db`
    INSERT INTO public.provider_files (organization_id, file_id, api_key_id, channel_id, channel_key_id)
    VALUES (${orgId}::uuid, ${fileId}, ${creator.keyId}::uuid, ${channelId}::uuid, ${channelKeyId}::uuid)
  `;
  await waitFor(async () => {
    const [charge] =
      await db`SELECT 1 FROM public.usage_charges WHERE response_id = ${response.id}`;
    return charge ?? null;
  });
  const itemPath = `/v1/conversations/${conversation.id}/items`;
  const [item] = (await send(creator.rawKey, "GET", itemPath)).data;
  const respond = (extra: Json) => ["POST", "/v1/responses", { model: MODEL, ...extra }] as const;
  const readers: Record<string, readonly [string, string, Json?]> = {
    response: ["GET", `/v1/responses/${response.id}`],
    "response input": ["GET", `/v1/responses/${response.id}/input_items`],
    "previous response": respond({ input: "y", previous_response_id: response.id }),
    generation: ["GET", `/v1/generation?id=${response.id}`],
    conversation: ["GET", `/v1/conversations/${conversation.id}`],
    "conversation items": ["GET", itemPath],
    "conversation item": ["GET", `${itemPath}/${item.id}`],
    "conversation update": ["POST", `/v1/conversations/${conversation.id}`, { metadata: {} }],
    "conversation append": ["POST", itemPath, { items: [{ role: "user", content: "more" }] }],
    video: ["GET", `/v1/videos/task_${taskId}`],
    file: ["GET", `/v1/files/${fileId}`],
    "file in a prompt": respond({ input: readFile(fileId) }),
  };
  const removals: Record<string, readonly [string, string, Json?]> = {
    "response removal": ["DELETE", `/v1/responses/${response.id}`],
    "item removal": ["DELETE", `${itemPath}/${item.id}`],
    "conversation removal": ["DELETE", `/v1/conversations/${conversation.id}`],
    "file removal": ["DELETE", `/v1/files/${fileId}`],
  };
  const outcome = async (rawKey: string, routes: typeof readers) =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(routes).map(async ([name, [method, path, body]]) => {
          const { status } = await call(rawKey, method, path, body);
          return [name, status === 200 ? "allowed" : status < 500 ? "refused" : status];
        }),
      ),
    );
  const all = (routes: typeof readers, value: string) =>
    Object.fromEntries(Object.keys(routes).map((name) => [name, value]));
  const listed = async (rawKey: string) => (await send(rawKey, "GET", "/v1/videos")).data.length;

  for (const rawKey of [colleague.rawKey, stranger]) {
    expect(await outcome(rawKey, { ...readers, ...removals })).toEqual(
      all({ ...readers, ...removals }, "refused"),
    );
    expect(await listed(rawKey)).toBe(0);
  }
  for (const rawKey of [creator.rawKey, admin.rawKey, organizationKey]) {
    expect(await outcome(rawKey, readers)).toEqual(all(readers, "allowed"));
    expect(await listed(rawKey)).toBe(1);
  }
  for (const [name, [method, path]] of Object.entries(removals))
    expect({ name, status: (await call(admin.rawKey, method, path)).status }).toEqual({
      name,
      status: 200,
    });
});

describe("a file ID in a provider answer", () => {
  const citation = (file_id: string) => ({
    type: "container_file_citation",
    container_id: "cntr_1",
    file_id,
    filename: "a.txt",
    start_index: 0,
    end_index: 1,
  });
  const tools = [{ type: "code_interpreter", container: { type: "auto" } }];
  const generate = (rawKey: string) =>
    send(rawKey, "POST", "/v1/responses", { model: MODEL, input: "x", tools });

  test("property: repeated citations cannot transfer a provider file to another member or organization", async () => {
    const organization = await seedOrganization();
    const outsider = await seedOrganization();
    const principals = [
      await addMember(organization.orgId, "MEMBER"),
      await addMember(organization.orgId, "MEMBER"),
      organization,
      outsider,
    ];
    for (const [ownerIndex, owner] of principals.entries()) {
      const fileId = `file_${crypto.randomUUID()}`;
      answer = () => message("done", [citation(fileId)]);
      await generate(owner.rawKey);
      answer = () => message("again", [citation(fileId), citation(fileId)]);
      for (const actor of principals) await generate(actor.rawKey);
      for (const [readerIndex, reader] of principals.entries()) {
        const visible = reader === owner || (reader === organization && owner !== outsider);
        const response = await call(reader.rawKey, "GET", `/v1/files/${fileId}`);
        expect(response.status, `owner ${ownerIndex}, reader ${readerIndex}`).toBe(
          visible ? 200 : 404,
        );
        await response.body?.cancel();
      }
    }
  });

  test("property: only output citations grant access when echoed request fields contain file IDs", async () => {
    const { rawKey } = await seedOrganization();
    for (let mask = 1; mask < 8; mask++) {
      const fileId = `file_${crypto.randomUUID()}`;
      const outputId = `file_${crypto.randomUUID()}`;
      const echoed = citation(fileId);
      answer = () => ({
        ...message("done", [citation(outputId)]),
        ...(mask & 1 ? { tools: [{ ...tools[0], description: echoed }] } : {}),
        ...(mask & 2 ? { metadata: echoed } : {}),
        ...(mask & 4 ? { input: [message("echoed", [echoed]).output[0]] } : {}),
      });
      await generate(rawKey);
      await send(rawKey, "GET", `/v1/files/${outputId}`);
      const response = await call(rawKey, "GET", `/v1/files/${fileId}`);
      expect(response.status, `echo mask ${mask}`).toBe(404);
      await response.body?.cancel();
    }
  });
});

test("symptom: an organization with zero data retention still had its data stored", async () => {
  const { db } = infra!;
  const { orgId, rawKey } = await seedOrganization();
  await db`
    INSERT INTO public.org_routing_preferences (organization_id, zdr_only) VALUES (${orgId}::uuid, true)
  `;
  await gateway!.deps.snapshotStore.reload();
  const post = async (path: string, body: Json) => {
    const response = await call(rawKey, "POST", path, body);
    return { status: response.status, code: ((await response.json()) as Json).error?.code };
  };
  const stored = { model: MODEL, input: "x" };
  expect((await post("/v1/responses", { ...stored, background: true })).status).toBe(400);
  expect(await post("/v1/conversations", { items: [] })).toEqual({
    status: 400,
    code: "response_storage_disabled",
  });
  await post("/v1/responses", stored);
  const [count] = await db<{ rows: number }[]>`
    SELECT (
      (SELECT count(*) FROM public.stored_responses WHERE organization_id = ${orgId}::uuid)
      + (SELECT count(*) FROM public.conversations WHERE organization_id = ${orgId}::uuid)
    )::int AS rows
  `;
  expect(count!.rows).toBe(0);
});
