import { afterEach, describe, expect, test } from "bun:test";
import type { Operation } from "@gateway/ai/values";
import type { InferenceLogAttempt } from "@gateway/db";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

type Json = Record<string, unknown>;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function serveUpstream(reply: () => Response) {
  const bodies: Json[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bodies.push((await request.json()) as Json);
      return reply();
    },
  });
  cleanups.push(() => void server.stop(true));
  return { bodies, url: `http://127.0.0.1:${server.port}` };
}

const claudeReply = () =>
  Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude",
    content: [{ type: "text", text: "read" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 2 },
  });

const chatReply = () =>
  Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  });

function makeFixture(options: Parameters<typeof makeGatewayUnitFixture>[0]) {
  const fixture = makeGatewayUnitFixture(options);
  cleanups.push(fixture.close);
  const logged: { attempts: readonly InferenceLogAttempt[] }[] = [];
  const deps = {
    ...fixture.deps,
    requestLogWriter: {
      ...fixture.deps.requestLogWriter,
      mode: "full" as const,
      enqueue: (entry: { attempts: readonly InferenceLogAttempt[] }) => void logged.push(entry),
    },
  };
  const send = (operation: Operation, path: string, body: Json) =>
    proxyInferenceRequest({
      deps,
      operation,
      request: new Request(`http://gw.local${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model: fixture.model.publicId, ...body }),
      }),
    });
  return { ...fixture, logged, send };
}

const documentPart = {
  type: "document",
  source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQ=" },
};
const documentRequest = {
  max_tokens: 64,
  messages: [{ role: "user", content: [documentPart] }],
};

describe("route selection when a protocol conversion is impossible", () => {
  test("symptom: a Messages document fails with 422 although a native backup channel can serve it", async () => {
    const primary = serveUpstream(chatReply);
    const backup = serveUpstream(claudeReply);
    const fx = makeFixture({
      upstreamBaseUrl: primary.url,
      preset: "deepseek",
      secondUpstreamBaseUrl: backup.url,
      secondPreset: "anthropic",
    });
    const response = await fx.send("messages", "/v1/messages", documentRequest);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-gateway-channel")).toBe("ch-backup");
    expect(primary.bodies).toHaveLength(0);
    expect(backup.bodies).toHaveLength(1);
    expect(backup.bodies[0]!.messages).toEqual(documentRequest.messages);
    expect(
      fx.logged[0]!.attempts.map(({ status, retry_kind, error_code }) => ({
        status,
        retry_kind,
        error_code,
      })),
    ).toEqual([
      { status: 422, retry_kind: "incompatible", error_code: "conversion_loss" },
      { status: 200, retry_kind: null, error_code: null },
    ]);
  });

  test("symptom: an incompatible request puts a healthy key into cooldown", async () => {
    const primary = serveUpstream(chatReply);
    const backup = serveUpstream(claudeReply);
    const fx = makeFixture({
      upstreamBaseUrl: primary.url,
      preset: "deepseek",
      secondUpstreamBaseUrl: backup.url,
      secondPreset: "anthropic",
    });
    for (let i = 0; i < 6; i++) {
      expect((await fx.send("messages", "/v1/messages", documentRequest)).status).toBe(200);
    }
    const plain = await fx.send("messages", "/v1/messages", {
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(plain.status).toBe(200);
    expect(plain.headers.get("x-gateway-channel")).toBe("ch-primary");
  });

  test("returns the original 422, tries each route once and releases the hold when no route fits", async () => {
    const primary = serveUpstream(chatReply);
    const backup = serveUpstream(chatReply);
    const fx = makeFixture({
      upstreamBaseUrl: primary.url,
      preset: "deepseek",
      secondUpstreamBaseUrl: backup.url,
    });
    const channel = fx.snapshot.routesByModelId.get(fx.model.id)![0]!.channel;
    (channel.keys as (typeof channel.keys)[number][]).push({
      ...channel.keys[0]!,
      id: "second-key",
    });
    const released: string[] = [];
    const releaseHold = fx.quotaGuard.releaseHold.bind(fx.quotaGuard);
    fx.quotaGuard.releaseHold = (organizationId, requestId, ...rest) => {
      released.push(requestId);
      return releaseHold(organizationId, requestId, ...rest);
    };
    const response = await fx.send("messages", "/v1/messages", documentRequest);

    expect(response.status).toBe(422);
    expect(await response.text()).toContain("conversion_loss");
    expect(primary.bodies).toHaveLength(0);
    expect(backup.bodies).toHaveLength(0);
    expect(fx.logged[0]!.attempts.map((attempt) => attempt.channel_id)).toEqual([
      "01960000-0000-7000-8000-000000000021",
      "01960000-0000-7000-8000-000000000022",
    ]);
    expect(new Set(released).size).toBe(1);
  });

  test("symptom: an upstream outage is reported as a client 422 when the backup cannot convert", async () => {
    const primary = serveUpstream(() => new Response("down", { status: 503 }));
    const backup = serveUpstream(chatReply);
    const fx = makeFixture({
      upstreamBaseUrl: primary.url,
      preset: "anthropic",
      secondUpstreamBaseUrl: backup.url,
      secondPreset: "deepseek",
    });
    const response = await fx.send("messages", "/v1/messages", documentRequest);
    expect(primary.bodies).toHaveLength(1);
    expect(backup.bodies).toHaveLength(0);
    expect(response.status).toBe(503);
  });
});

describe("x-gateway-dropped-fields", () => {
  const imageRequest = {
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "high" },
          },
        ],
      },
    ],
  };

  test("symptom: a compat conversion drops a field without telling the client", async () => {
    const upstream = serveUpstream(claudeReply);
    const fx = makeFixture({ upstreamBaseUrl: upstream.url, preset: "anthropic" });
    const converted = await fx.send("chat", "/v1/chat/completions", imageRequest);
    expect(converted.status).toBe(200);
    expect(converted.headers.get("x-gateway-dropped-fields")).toBe("image.detail");

    const lossless = await fx.send("chat", "/v1/chat/completions", {
      messages: [{ role: "user", content: "hi" }],
    });
    expect(lossless.status).toBe(200);
    expect(lossless.headers.has("x-gateway-dropped-fields")).toBe(false);
  });

  test("symptom: a converted stream does not report dropped fields", async () => {
    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 5, output_tokens: 1 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ];
    const upstream = serveUpstream(
      () =>
        new Response(
          events
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const fx = makeFixture({ upstreamBaseUrl: upstream.url, preset: "anthropic" });
    const response = await fx.send("chat", "/v1/chat/completions", {
      ...imageRequest,
      stream: true,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("[DONE]");
    expect(response.headers.get("x-gateway-dropped-fields")).toBe("image.detail");
  });
});

test("a 30 MiB inline image with JSON overhead survives Chat to Messages conversion under the default body limit", async () => {
  const upstream = serveUpstream(claudeReply);
  const fx = makeFixture({ upstreamBaseUrl: upstream.url, preset: "anthropic" });
  const head = "iVBORw0KGgo=";
  const encoded = head.slice(0, -1) + "A".repeat(40 * 1024 * 1024 - 15) + "dGFp";
  const answer = await fx.send("chat", "/v1/chat/completions", {
    max_tokens: 96,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "read" },
          { type: "image_url", image_url: { url: "data:image/png;base64," + encoded } },
        ],
      },
    ],
  });
  expect(answer.status).toBe(200);
  expect(upstream.bodies).toHaveLength(1);
  const sent = upstream.bodies[0] as {
    max_tokens: number;
    messages: { content: { type: string; source?: { data: string; media_type: string } }[] }[];
  };
  expect(sent.max_tokens).toBe(96);
  const image = sent.messages[0]!.content.find((part) => part.type === "image")?.source;
  expect(image?.media_type).toBe("image/png");
  expect(image?.data === encoded).toBe(true);
});
