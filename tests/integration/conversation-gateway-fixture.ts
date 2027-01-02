import { expect } from "bun:test";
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

export type Json = ReturnType<typeof JSON.parse>;

const ENCRYPTION_KEYS = "v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
export const KEY_PEPPER = "conversations-pepper";
const REDIS_KEY_PREFIX = "stg_conversations";
export const CLAUDE = "conversation-claude";
const usage = { input_tokens: 10, output_tokens: 5 };
export const upstream = {
  requests: [] as Json[],
  gate: Promise.resolve(),
  status: 200,
  aborted: 0,
  files: new Map<string, string | Uint8Array<ArrayBuffer>>(),
  fileKeys: [] as (string | null)[],
  messageKeys: [] as (string | null)[],
};

export let infra: Awaited<ReturnType<typeof startIsolatedPgRedis>> | undefined;
let quotaGuard: QuotaGuard | undefined;
let gateways: GatewayInstance[] = [];
export let servers: ReturnType<typeof Bun.serve>[] = [];
let upstreamServer: ReturnType<typeof Bun.serve> | undefined;
let organizations = 0;

function generatedFileBlocks(): Json[] {
  return [
    { type: "server_tool_use", id: "srv_1", name: "bash_code_execution", input: { command: "x" } },
    {
      type: "bash_code_execution_tool_result",
      tool_use_id: "srv_1",
      content: {
        type: "bash_code_execution_result",
        stdout: "",
        stderr: "",
        return_code: 0,
        content: [...upstream.files.keys()].map((file_id) => ({
          type: "bash_code_execution_output",
          file_id,
        })),
      },
    },
  ];
}

function claudeStream(): Response {
  const encoder = new TextEncoder();
  const { gate } = upstream;
  const frame = (event: Json) =>
    encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  const delta = (text: string) =>
    frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(
          frame({
            type: "message_start",
            message: { id: "msg_up", type: "message", role: "assistant", content: [], usage },
          }),
        );
        controller.enqueue(
          frame({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
        );
        controller.enqueue(delta("first "));
        await gate;
        try {
          controller.enqueue(delta("second"));
          controller.enqueue(frame({ type: "content_block_stop", index: 0 }));
          controller.enqueue(
            frame({
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 5 },
            }),
          );
          controller.enqueue(frame({ type: "message_stop" }));
          controller.close();
        } catch {
          upstream.aborted++;
        }
      },
      cancel() {
        upstream.aborted++;
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

export async function seedCustomer() {
  const { db } = infra!;
  const { orgId, keyId } = await seedBillingOrg(db, ++organizations, "USD");
  const rawKey = `sk-conv-${organizations}-${crypto.randomUUID()}`;
  await db`UPDATE public.api_keys SET key_hash = ${verifier(rawKey, KEY_PEPPER)} WHERE id = ${keyId}::uuid`;
  await creditTopup(db, quotaGuard!, {
    organizationId: orgId,
    cashAtoms: 1_000_000_000n,
    idempotencyKey: `topup-${orgId}`,
  });
  return { orgId, rawKey };
}

export function call(
  rawKey: string,
  method: string,
  path: string,
  body?: Json,
  instance = 0,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${servers[instance]!.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
}

export async function send(
  rawKey: string,
  method: string,
  path: string,
  body?: Json,
  status = 200,
) {
  const response = await call(rawKey, method, path, body);
  const json = (await response.json()) as Json;
  expect(response.status, JSON.stringify(json)).toBe(status);
  return json;
}

export const respond = (rawKey: string, body: Json, status = 200) =>
  send(rawKey, "POST", "/v1/responses", { model: CLAUDE, ...body }, status);

export const settledStatus = (rawKey: string, id: string) =>
  waitFor(async () => {
    const response = await send(rawKey, "GET", `/v1/responses/${id}`);
    return ["queued", "in_progress"].includes(response.status) ? null : response;
  });

export const events = (wire: string): Json[] =>
  wire
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));

export const charges = async (orgId: string) =>
  infra!.db<{ response_id: string; output_tokens: string }[]>`
    SELECT response_id, output_tokens::text AS output_tokens
    FROM public.usage_charges WHERE organization_id = ${orgId}::uuid
  `;

export function holdUpstream(): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  upstream.gate = promise;
  return resolve;
}

export async function startConversationGateways(): Promise<void> {
  infra = await startIsolatedPgRedis({
    prefix: "/tmp/stg-conv-",
    pgUser: "conv_pg",
    dbName: "stg_conv",
  });
  const { databaseUrl, redisUrl, db } = infra;
  quotaGuard = createRedisQuotaGuard(redisUrl, {
    keyPrefix: REDIS_KEY_PREFIX,
    defaultGwId: "gw-conv",
  });
  await waitFor(async () => ((await quotaGuard!.ping()) ? true : null));
  upstreamServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request) {
      const [, , , fileId, content] = new URL(request.url).pathname.split("/");
      if (request.method !== "POST") {
        upstream.fileKeys.push(request.headers.get("x-api-key"));
        const data = upstream.files.get(fileId ?? "");
        if (data === undefined) return Response.json({ type: "error" }, { status: 404 });
        if (request.method === "DELETE") {
          upstream.files.delete(fileId!);
          return Response.json({ id: fileId, type: "file_deleted" });
        }
        if (content) return new Response(data, { headers: { "content-type": "text/html" } });
        return Response.json({
          id: fileId,
          type: "file",
          filename: "chart.html",
          mime_type: "text/html",
          size_bytes: typeof data === "string" ? Buffer.byteLength(data) : data.byteLength,
          created_at: "2026-01-01T00:00:00Z",
          downloadable: true,
        });
      }
      if (new URL(request.url).pathname === "/v1/files") {
        upstream.fileKeys.push(request.headers.get("x-api-key"));
        const id = `file_${crypto.randomUUID().replaceAll("-", "")}`;
        const form = await request.formData();
        if (form.has("model")) return Response.json({ type: "error" }, { status: 400 });
        const file = form.get("file");
        if (!(file instanceof File)) return Response.json({ type: "error" }, { status: 400 });
        upstream.files.set(id, new Uint8Array(await file.arrayBuffer()));
        return Response.json({ id, type: "file", filename: "notes.txt", downloadable: false });
      }
      upstream.messageKeys.push(request.headers.get("x-api-key"));
      const body = (await request.json()) as Json;
      upstream.requests.push(body);
      if (upstream.status !== 200)
        return Response.json(
          { type: "error", error: { type: "invalid_request_error", message: "bad input" } },
          { status: upstream.status },
        );
      if (body.stream) return claudeStream();
      await upstream.gate;
      return Response.json({
        id: "msg_up",
        type: "message",
        role: "assistant",
        model: CLAUDE,
        content: [
          ...(upstream.files.size && body.tools ? generatedFileBlocks() : []),
          { type: "text", text: "claude says hi" },
        ],
        stop_reason: "end_turn",
        usage,
      });
    },
  });
  const [modelId, channelId, keyId] = [fastUuidV7(), fastUuidV7(), fastUuidV7()];
  await db`
    INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, context_window, max_output_tokens)
    VALUES (${modelId}::uuid, ${CLAUDE}, ${CLAUDE}, 'anthropic', ARRAY['chat'], 128000, 8192)
  `;
  await db`
    INSERT INTO public.channels (id, name, provider_preset, base_url, routing_policy, cost_multiplier_bps, priority, weight)
    VALUES (${channelId}::uuid, ${CLAUDE}, 'anthropic', ${`http://127.0.0.1:${upstreamServer.port}`}, '{}'::jsonb, 10000, 100, 100)
  `;
  for (const [id, label] of [
    [keyId, "first"],
    [fastUuidV7(), "second"],
  ] as const) {
    const secret = encryptWithKeyring(
      `sk-upstream-${label}`,
      parseEncryptionKeyring(ENCRYPTION_KEYS),
      `channel_key:${channelId}:${id}`,
    );
    await db`
      INSERT INTO public.channel_keys (id, channel_id, label, encrypted_secret, secret_hint, weight)
      VALUES (${id}::uuid, ${channelId}::uuid, ${label}, ${secret}, '...eam', 100)
    `;
  }
  await db`
    INSERT INTO public.model_routes (id, model_id, channel_id, upstream_model_id, priority, weight)
    VALUES (${fastUuidV7()}::uuid, ${modelId}::uuid, ${channelId}::uuid, ${CLAUDE}, 100, 100)
  `;
  const rates = { input: "1.00", output: "2.00", cache_read: "0.10" };
  await seedModelPriceVersions(db, { modelId, customerRatesUsd: rates, supplierRatesUsd: rates });
  const otherId = fastUuidV7();
  await db`
    INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, context_window, max_output_tokens)
    VALUES (${otherId}::uuid, 'other-claude', 'other-claude', 'anthropic', ARRAY['chat'], 128000, 8192)
  `;
  await seedModelPriceVersions(db, {
    modelId: otherId,
    customerRatesUsd: rates,
    supplierRatesUsd: rates,
  });
  await db`
    UPDATE public.price_versions
    SET
      rates = rates || ${{ code_interpreter_sessions: { numerator: "30000000", denominator: "1" } }}::jsonb,
      ceilings = ceilings || ${{ code_interpreter_sessions: "1" }}::jsonb
    WHERE model_id = ${modelId}::uuid
  `;
  for (const id of ["gw-conv-a", "gw-conv-b"]) {
    const gateway = createGatewayApp({
      db: infra.gatewayDb,
      quotaGuard,
      config: loadGatewayConfig({
        DATABASE_URL: databaseUrl,
        REDIS_URL: redisUrl,
        REDIS_KEY_PREFIX,
        ENCRYPTION_KEYS,
        KEY_PEPPER,
        ALLOW_PRIVATE_UPSTREAM: "1",
        CONVERSATION_STORAGE_MB: "1",
        GATEWAY_INSTANCE_ID: id,
      }),
    });
    await gateway.start();
    gateways.push(gateway);
    servers.push(
      Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, fetch: gateway.app.fetch }),
    );
  }
}

export function resetUpstream(): void {
  upstream.requests = [];
  upstream.gate = Promise.resolve();
  upstream.status = 200;
  upstream.aborted = 0;
  upstream.files.clear();
  upstream.fileKeys = [];
  upstream.messageKeys = [];
}

export async function stopConversationGateways(): Promise<void> {
  for (const server of servers) server.stop(true);
  for (const gateway of gateways) await gateway.close().catch(() => undefined);
  upstreamServer?.stop(true);
  await quotaGuard?.close().catch(() => undefined);
  await infra?.stop();
  servers = [];
  gateways = [];
}
