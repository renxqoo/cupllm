import { afterEach, describe, expect, test } from "bun:test";
import type { SettlementBatcher, SettlementItem } from "@gateway/billing";
import type { Operation } from "@gateway/ai/values";
import { proxyInferenceRequest } from "../proxy.ts";
import type { InferenceRequestLogEntry } from "../request-log-writer.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

type Json = Record<string, unknown>;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(reply: () => Response, preset: "deepseek" | "anthropic" | "gemini" | "openai") {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return reply();
    },
  });
  const settled: SettlementItem[] = [];
  const batcher: SettlementBatcher = {
    submit: async (item) => {
      settled.push(item);
      await fixture.quotaGuard.releaseHold(item.organizationId, item.requestId);
      return {
        requestId: item.requestId,
        chargeId: "01960000-0000-7000-8000-000000000099",
        organizationId: item.organizationId,
        status: "COMMITTED",
        subDeductedAtoms: 0n,
        grantDeductedAtoms: 0n,
        cashDeductedAtoms: item.customerCostAtoms,
      };
    },
    databaseReady: async () => true,
    checkpoint: async () => true,
    drain: async () => undefined,
  };
  const url = `http://127.0.0.1:${server.port}`;
  const fixture = makeGatewayUnitFixture({
    batcher,
    preset,
    upstreamBaseUrl: url,
    secondPreset: preset,
    secondUpstreamBaseUrl: url,
  });
  const logged: InferenceRequestLogEntry[] = [];
  cleanups.push(fixture.close, () => void server.stop(true));
  const send = (operation: Operation, path: string, body: Json) =>
    proxyInferenceRequest({
      deps: {
        ...fixture.deps,
        requestLogWriter: {
          ...fixture.deps.requestLogWriter,
          mode: "errors_only",
          enqueue: (entry) => void logged.push(entry),
        },
      },
      operation,
      request: new Request(`http://gw.local${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model: fixture.model.publicId, ...body }),
      }),
    });
  return { settled, send, logged, fixture, calls: () => calls };
}

const sse = (events: readonly (Json | "[DONE]")[]) =>
  new Response(
    events
      .map((event) =>
        event === "[DONE]"
          ? "data: [DONE]\n\n"
          : `${typeof event.type === "string" ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

const answer = "the complete answer";
const chatUnary = (usage: Json) =>
  Response.json({
    id: "c1",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
    usage,
  });
const chatStream = (usage: Json) =>
  sse([
    {
      id: "c1",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      choices: [{ index: 0, delta: { role: "assistant", content: answer } }],
    },
    {
      id: "c1",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
    { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage },
    "[DONE]",
  ]);
const messages = [{ role: "user", content: "hi" }];
const wrongTotal = { prompt_tokens: 50, completion_tokens: 20, total_tokens: 999 };

const conversations = [
  ["chat", "/v1/chat/completions", { messages }],
  ["messages", "/v1/messages", { messages, max_tokens: 64 }],
  ["responses", "/v1/responses", { input: "hi", store: false }],
] as const;

describe("an upstream answer whose usage numbers disagree", () => {
  for (const [operation, path, body] of conversations)
    for (const stream of [false, true])
      test(`symptom: a complete ${operation} ${stream ? "stream" : "answer"} is discarded and paid for twice when total_tokens is wrong`, async () => {
        const fx = setup(
          () => (stream ? chatStream(wrongTotal) : chatUnary(wrongTotal)),
          "deepseek",
        );
        const response = await fx.send(operation, path, { ...body, stream });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain(answer);
        expect(fx.calls()).toBe(1);
        expect(fx.settled).toHaveLength(1);
        expect(fx.settled[0]).toMatchObject({ inputTokens: 50n, outputTokens: 20n });
        expect(fx.fixture.deps.metrics.renderPrometheus()).toContain(
          'stg_gateway_usage_conflicts_total{channel_id="01960000-0000-7000-8000-000000000021"} 1',
        );
        expect(fx.logged).toMatchObject([
          { http_status: 200, notices: [{ code: "usage_conflict", detail: expect.any(String) }] },
        ]);
      });

  for (const stream of [false, true])
    test.each(conversations)(
      `property: %s keeps input-only evidence and estimates the delivered output (stream=${stream})`,
      async (operation, path, body) => {
        let prompt_tokens = 1;
        const fx = setup(() => (stream ? chatStream : chatUnary)({ prompt_tokens }), "deepseek");
        for (const input of [1, 50, 203]) {
          prompt_tokens = input;
          const response = await fx.send(operation, path, { ...body, stream });
          expect(response.status).toBe(200);
          expect(await response.text()).toContain(answer);
          const item = fx.settled.at(-1)!;
          expect(item.inputTokens).toBe(BigInt(input));
          expect(item.outputTokens).toBeGreaterThanOrEqual(1n);
          expect(item.outputTokens).toBeLessThanOrEqual(BigInt(answer.length));
        }
        expect(fx.calls()).toBe(3);
        expect(fx.settled).toHaveLength(3);
        expect(fx.settled[1]!.customerCostAtoms - fx.settled[0]!.customerCostAtoms).toBe(98_000n);
        expect(fx.settled[2]!.customerCostAtoms - fx.settled[1]!.customerCostAtoms).toBe(306_000n);
        expect(new Set(fx.settled.map((item) => item.outputTokens)).size).toBe(1);
      },
    );

  for (const stream of [false, true])
    test(`a ${stream ? "streamed" : "unary"} answer reported as zero output is billed on an estimate, not for free`, async () => {
      const usage = { prompt_tokens: 50, completion_tokens: 0, total_tokens: 50 };
      const fx = setup(() => (stream ? chatStream(usage) : chatUnary(usage)), "deepseek");
      const response = await fx.send("chat", "/v1/chat/completions", { messages, stream });
      expect(await response.text()).toContain(answer);
      expect(fx.calls()).toBe(1);
      expect(fx.settled[0]!.inputTokens).toBe(50n);
      expect(fx.settled[0]!.outputTokens).toBeGreaterThanOrEqual(1n);
      expect(fx.settled[0]!.outputTokens).toBeLessThanOrEqual(BigInt(answer.length));
    });

  test("a Gemini stream with a wrong total is delivered to a Chat client", async () => {
    const fx = setup(
      () =>
        sse([
          { candidates: [{ index: 0, content: { role: "model", parts: [{ text: answer }] } }] },
          {
            candidates: [
              {
                index: 0,
                content: { role: "model", parts: [{ text: "." }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 10 },
          },
        ]),
      "gemini",
    );
    const response = await fx.send("chat", "/v1/chat/completions", { messages, stream: true });
    const text = await response.text();
    expect(text).toContain(answer);
    expect(text).toContain("[DONE]");
    expect(fx.calls()).toBe(1);
    expect(fx.settled[0]).toMatchObject({ inputTokens: 50n, outputTokens: 20n });
  });

  test("consistent usage raises no conflict", async () => {
    const fx = setup(
      () => chatUnary({ prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 }),
      "deepseek",
    );
    expect((await fx.send("chat", "/v1/chat/completions", { messages })).status).toBe(200);
    expect(fx.settled[0]).toMatchObject({ inputTokens: 50n, outputTokens: 20n });
    expect(fx.logged).toEqual([]);
    expect(fx.fixture.deps.metrics.renderPrometheus()).not.toContain("usage_conflicts_total");
  });
});

for (const total of [1, 2, 7, 500]) {
  for (const short of new Set([0, 1, Math.floor((total * 3) / 5), total - 1, total])) {
    const long = total - short;
    test.each([
      { ephemeral_5m_input_tokens: short },
      { ephemeral_1h_input_tokens: long },
      { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long },
    ])(`property: cache writes add to ${total} for TTL partition %j`, async (cache_creation) => {
      const { send, settled } = setup(
        () =>
          Response.json({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "m",
            content: [{ type: "text", text: answer }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cache_creation_input_tokens: total,
              cache_creation,
            },
          }),
        "anthropic",
      );
      const result = await send("messages", "/v1/messages", { messages, max_tokens: 64 });
      expect(result.status, await result.text()).toBe(200);
      expect(settled).toHaveLength(1);
      expect(settled[0]).toMatchObject({
        cacheWrite5mTokens: BigInt(short),
        cacheWrite1hTokens: BigInt(long),
        customerCostAtoms: 40_000n + BigInt(total) * 2_000n,
      });
    });
  }
}

test.each([false, true])(
  "property: a 12h cache split remains auditable after settlement (stream=%s)",
  async (stream) => {
    for (const long of [0, 1, 3, 10]) {
      const usage = {
        prompt_tokens: 20,
        completion_tokens: 5,
        total_tokens: 25,
        prompt_tokens_details: {
          cache_write_tokens: 10,
          cache_write_tokens_details: { ttl_12h_tokens: long },
        },
      };
      const { send, settled } = setup(
        () => (stream ? chatStream(usage) : chatUnary(usage)),
        "openai",
      );
      const result = await send("chat", "/v1/chat/completions", { messages, stream });
      expect(await result.text()).toContain(answer);
      expect(settled).toHaveLength(1);
      expect(settled[0]).toMatchObject({
        inputTokens: 10n,
        outputTokens: 5n,
        cacheWrite5mTokens: BigInt(10 - long),
        cacheWrite1hTokens: 0n,
        cacheWrite12hTokens: BigInt(long),
        customerCostAtoms: 60_000n,
        pricingSnapshot: {
          usage: { cache_write_tokens: "10", cache_write_12h_tokens: String(long) },
        },
      });
    }
  },
);

for (const stream of [false, true])
  test.each([
    ["audio_seconds", { audio_seconds: "unknown" }],
    ["video_seconds", { video_seconds: "1".repeat(201) }],
    ["seconds", { seconds: "bad" }],
    ["audio_ms", { audio_ms: -1 }],
    ["video_ms", { video_ms: "bad" }],
    ["audio aliases", { audio_ms: 2500, seconds: 2 }],
    ["video aliases", { video_ms: 1, video_seconds: 1 }],
  ] as const)(
    `property: malformed %s cannot discard a priced answer or cause failover (stream=${stream})`,
    async (_, bad) => {
      const usage = {
        prompt_tokens: 50,
        completion_tokens: 20,
        total_tokens: 70,
        type: "duration",
        prompt_tokens_details: { cached_tokens: 7, cache_write_tokens: 13 },
        ...bad,
      };
      const fx = setup(() => (stream ? chatStream(usage) : chatUnary(usage)), "openai");
      const result = await fx.send("chat", "/v1/chat/completions", { messages, stream });
      const text = await result.text();
      expect(result.status, text).toBe(200);
      expect(text).toContain(answer);
      if (stream) expect(text).toContain("[DONE]");
      expect(fx.calls()).toBe(1);
      expect(fx.settled).toMatchObject([
        {
          inputTokens: 30n,
          cacheReadTokens: 7n,
          cacheWrite5mTokens: 13n,
          outputTokens: 20n,
          customerCostAtoms: 180_000n,
        },
      ]);
      expect(fx.logged).toMatchObject([{ notices: [{ code: "usage_conflict" }] }]);
    },
  );

test.each(["combined", "total first", "subset first", "after conflict"] as const)(
  "property: split cache evidence cannot inflate a Chat stream or erase long writes (%s)",
  async (order) => {
    const total = { cache_write_tokens: 30 };
    const subset = { cache_write_tokens_details: { ttl_12h_tokens: 20 } };
    const detail = (prompt_tokens_details: Json) => ({
      choices: [],
      usage: { prompt_tokens_details },
    });
    const split =
      order === "total first"
        ? [detail(total), detail(subset)]
        : order === "subset first"
          ? [detail(subset), detail(total)]
          : [detail({ ...total, ...subset })];
    const fx = setup(
      () =>
        sse([
          { choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } },
          ...(order === "after conflict" ? [{ choices: [], usage: { audio_seconds: -1 } }] : []),
          ...split,
          "[DONE]",
        ]),
      "openai",
    );
    const response = await fx.send("chat", "/v1/chat/completions", {
      messages,
      stream: true,
      stream_options: { include_usage: true },
    });
    const text = await response.text();
    expect(text).toContain(answer);
    expect(text).toContain("[DONE]");
    expect(fx.settled).toMatchObject([
      {
        customerCostAtoms: 240_000n,
        inputTokens: 70n,
        outputTokens: 10n,
        cacheWrite5mTokens: 10n,
        cacheWrite12hTokens: 20n,
      },
    ]);
    const events = text
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)));
    expect(events.filter((event) => event.usage).at(-1)?.usage).toMatchObject({
      prompt_tokens: 100,
      total_tokens: 110,
      prompt_tokens_details: {
        cache_write_tokens: 30,
        cache_write_tokens_details: { ttl_12h_tokens: 20 },
      },
    });
    if (order !== "after conflict") expect(fx.logged).toEqual([]);
  },
);

test.each([false, true])(
  "unresolved long writes must not invent cache charges or drop an answer (stream=%s)",
  async (stream) => {
    const usage = {
      prompt_tokens: 100,
      completion_tokens: 10,
      total_tokens: 110,
      prompt_tokens_details: { cache_write_tokens_details: { ttl_12h_tokens: 20 } },
    };
    const fx = setup(() => (stream ? chatStream(usage) : chatUnary(usage)), "openai");
    const response = await fx.send("chat", "/v1/chat/completions", { messages, stream });
    const text = await response.text();
    expect(text).toContain(answer);
    if (stream) expect(text).toContain("[DONE]");
    expect(fx.calls()).toBe(1);
    expect(fx.settled).toMatchObject([
      {
        inputTokens: 100n,
        outputTokens: 10n,
        customerCostAtoms: 240_000n,
        cacheWrite12hTokens: 0n,
      },
    ]);
    expect(fx.logged).toMatchObject([{ notices: [{ code: "usage_conflict" }] }]);
  },
);

test.each(["total first", "subset first", "repeated prompt"] as const)(
  "an invalid duration on the final prompt must not erase earlier cache evidence (%s)",
  async (order) => {
    const total = { cache_write_tokens: 30 };
    const long = { cache_write_tokens_details: { ttl_12h_tokens: 20 } };
    const initial =
      order === "total first" ? total : order === "subset first" ? long : { ...total, ...long };
    const remaining = order === "total first" ? long : order === "subset first" ? total : undefined;
    const fx = setup(
      () =>
        sse([
          { choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }] },
          {
            choices: [],
            usage: {
              prompt_tokens: order === "repeated prompt" ? 100 : undefined,
              prompt_tokens_details: initial,
            },
          },
          {
            choices: [],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
              audio_seconds: -1,
              prompt_tokens_details: remaining,
            },
          },
          "[DONE]",
        ]),
      "openai",
    );
    const response = await fx.send("chat", "/v1/chat/completions", { messages, stream: true });
    const text = await response.text();
    expect(text).toContain(answer);
    expect(text).toContain("[DONE]");
    expect(fx.calls()).toBe(1);
    expect(fx.settled).toMatchObject([
      {
        inputTokens: 70n,
        outputTokens: 10n,
        cacheWrite5mTokens: 10n,
        cacheWrite12hTokens: 20n,
        customerCostAtoms: 240_000n,
      },
    ]);
    expect(fx.logged).toMatchObject([{ notices: [{ code: "usage_conflict" }] }]);
  },
);

test.each([false, true])(
  "property: out-of-range JSON duration literals cannot discard a Chat answer (stream=%s)",
  async (stream) => {
    for (const literal of ["1e-123456", "0." + "1".repeat(200), "1e+123456"]) {
      const usage = { prompt_tokens: 12, completion_tokens: 5, audio_seconds: "RAW" };
      const reply = stream ? chatStream(usage) : chatUnary(usage);
      const wire = (await reply.text()).replace('"RAW"', literal);
      const fx = setup(() => new Response(wire, { headers: reply.headers }), "openai");
      const result = await fx.send("chat", "/v1/chat/completions", { messages, stream });
      const text = await result.text();
      expect(result.status, literal + " " + text).toBe(200);
      expect(text).toContain(answer);
      if (stream) expect(text).toContain("[DONE]");
      expect(fx.calls()).toBe(1);
      expect(fx.settled).toMatchObject([
        { inputTokens: 12n, outputTokens: 5n, mediaUnits: 0n, customerCostAtoms: 44_000n },
      ]);
      expect(fx.logged).toMatchObject([{ notices: [{ code: "usage_conflict" }] }]);
    }
  },
);

for (const preset of ["openai", "gemini"] as const)
  test.each([1, 12])(
    `property: ${preset} unary text in %i parts cannot inflate a Chat charge`,
    async (count) => {
      const parts = Array.from({ length: count }, () => ({ text: "a".repeat(12 / count) }));
      const upstream =
        preset === "gemini"
          ? {
              candidates: [{ index: 0, content: { role: "model", parts }, finishReason: "STOP" }],
              usageMetadata: {
                promptTokenCount: 10,
                candidatesTokenCount: 51,
                totalTokenCount: 61,
              },
            }
          : {
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: parts.map(({ text }) => ({ type: "text", text })),
                  },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 51, total_tokens: 61 },
            };
      const fx = setup(() => Response.json(upstream), preset);
      const result = await fx.send("chat", "/v1/chat/completions", { messages, max_tokens: 50 });
      expect(result.status).toBe(200);
      const { content } = (await result.json()).choices[0].message;
      const text = Array.isArray(content) ? content.map((part) => part.text).join("") : content;
      expect(text).toBe("a".repeat(12));
      expect(fx.calls()).toBe(1);
      expect(fx.settled).toMatchObject([
        { outputTokens: 3n, customerCostAtoms: 32_000n, supplierCostAtoms: 16_000n },
      ]);
    },
  );

test.each([1, 2, 3, 4, 6, 12])(
  "property: splitting the same answer into %i deltas cannot change an inflated usage charge",
  async (count) => {
    const text = "a".repeat(12);
    const fx = setup(
      () =>
        sse([
          ...Array.from({ length: count }, () => ({
            choices: [{ index: 0, delta: { content: "a".repeat(12 / count) } }],
          })),
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 51, total_tokens: 61 } },
          "[DONE]",
        ]),
      "openai",
    );
    const result = await fx.send("chat", "/v1/chat/completions", {
      messages,
      max_tokens: 50,
      stream: true,
    });
    const wire = await result.text();
    expect(wire).toContain("[DONE]");
    expect(
      wire
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .flatMap((line) => JSON.parse(line.slice(6)).choices)
        .map((choice) => choice.delta.content)
        .join(""),
    ).toBe(text);
    expect(fx.calls()).toBe(1);
    expect(fx.settled).toMatchObject([
      { outputTokens: 3n, customerCostAtoms: 32_000n, supplierCostAtoms: 16_000n },
    ]);
  },
);

for (const stream of [false, true])
  test.each([undefined, 0, 1, 127_999, 128_000, 128_001, 200_000_001])(
    `property: an oversized local estimate cannot make input exceed the model window with report %s (stream=${stream})`,
    async (prompt) => {
      const usage = { prompt_tokens: prompt, completion_tokens: 5 };
      const fx = setup(() => (stream ? chatStream(usage) : chatUnary(usage)), "openai");
      const result = await fx.send("chat", "/v1/chat/completions", {
        messages: [{ role: "user", content: "a".repeat(512_000) }],
        stream,
        max_tokens: 5,
      });
      const text = await result.text();
      expect(text).toContain(answer);
      if (stream) expect(text).toContain("[DONE]");
      expect(fx.calls()).toBe(1);
      const input = BigInt(Math.min(prompt ?? 128_000, 128_000));
      expect(fx.settled).toMatchObject([
        {
          inputTokens: input,
          outputTokens: 5n,
          customerCostAtoms: input * 2000n + 20_000n,
          supplierCostAtoms: input * 1000n + 10_000n,
        },
      ]);
      if (prompt && prompt > 128_000)
        expect(fx.settled[0]?.pricingSnapshot).toMatchObject({
          reported_usage: { input_tokens: String(prompt) },
        });
    },
  );

test.each([
  [135, 15n, 300_000n, 150_000n],
  [145, 25n, 340_000n, 170_000n],
] as const)(
  "a late Gemini tool count preserves both charges and the complete Chat answer for total %i",
  async (totalTokenCount, outputTokens, customerCostAtoms, supplierCostUsdAtoms) => {
    const fx = setup(
      () =>
        sse([
          {
            candidates: [
              {
                index: 0,
                content: { role: "model", parts: [{ text: answer }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 100,
              cachedContentTokenCount: 80,
              candidatesTokenCount: 15,
              thoughtsTokenCount: 10,
              totalTokenCount,
            },
          },
          { usageMetadata: { toolUsePromptTokenCount: 20 } },
        ]),
      "gemini",
    );
    const response = await fx.send("chat", "/v1/chat/completions", { messages, stream: true });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain(answer);
    expect(text).toContain("[DONE]");
    expect(fx.calls()).toBe(1);
    expect(fx.settled).toMatchObject([
      {
        inputTokens: 40n,
        cacheReadTokens: 80n,
        outputTokens,
        customerCostAtoms,
        supplierCostUsdAtoms,
      },
    ]);
    expect(fx.logged).toEqual([]);
  },
);

test.each(["inline", "repeated", "trailer"] as const)(
  "a Gemini %s total including thoughts charges the same 15 output tokens exactly once",
  async (mode) => {
    const counts = { candidatesTokenCount: 15, thoughtsTokenCount: 10 };
    const total = { totalTokenCount: 135 };
    const fx = setup(
      () =>
        sse([
          {
            candidates: [{ index: 0, content: { role: "model", parts: [{ text: answer }] } }],
            usageMetadata: {
              promptTokenCount: 100,
              toolUsePromptTokenCount: 20,
              cachedContentTokenCount: 80,
              ...(mode === "repeated" && counts),
            },
          },
          {
            candidates: [
              {
                index: 0,
                content: { role: "model", parts: [{ text: "." }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { ...counts, audio_seconds: -1, ...(mode !== "trailer" && total) },
          },
          ...(mode === "trailer" ? [{ usageMetadata: total }] : []),
        ]),
      "gemini",
    );
    const response = await fx.send("chat", "/v1/chat/completions", { messages, stream: true });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain(answer);
    expect(text).toContain("[DONE]");
    expect(fx.calls()).toBe(1);
    expect(fx.settled).toMatchObject([
      {
        inputTokens: 40n,
        cacheReadTokens: 80n,
        outputTokens: 15n,
        customerCostAtoms: 300_000n,
        supplierCostUsdAtoms: 150_000n,
      },
    ]);
  },
);

test.each([false, true])(
  "property: context and output overruns discard only their own dependent counts without retry (stream=%s)",
  async (stream) => {
    let usage: Json = {};
    const fx = setup(() => (stream ? chatStream : chatUnary)(usage), "openai");
    let requests = 0;
    const send = async () => {
      const response = await fx.send("chat", "/v1/chat/completions", {
        messages,
        max_tokens: 4096,
        stream,
      });
      const wire = await response.text();
      const label = JSON.stringify(usage);
      expect(response.status, wire).toBe(200);
      expect(wire, label).toContain(answer);
      if (stream) expect(wire, label).toContain("data: [DONE]");
      requests++;
      expect(fx.calls(), label).toBe(requests);
      expect(fx.settled, label).toHaveLength(requests);
      return fx.settled.at(-1)!;
    };
    const estimate = await send();
    expect(estimate.inputTokens).toBeGreaterThan(0n);
    expect(estimate.outputTokens).toBeGreaterThan(0n);
    for (const prompt of [128_000, 128_001]) {
      for (const output of [4096, 4097]) {
        for (const long of [0, 2, 5]) {
          usage = {
            prompt_tokens: prompt,
            completion_tokens: output,
            total_tokens: prompt + output,
            prompt_tokens_details: {
              cached_tokens: 7,
              cache_write_tokens: 5,
              cache_write_tokens_details: { ttl_12h_tokens: long },
            },
            completion_tokens_details: { reasoning_tokens: 3 },
          };
          const item = await send();
          const validInput = prompt === 128_000;
          const validOutput = output === 4096;
          const input = validInput ? 128_000n : estimate.inputTokens!;
          const acceptedOutput = validOutput ? 4096n : estimate.outputTokens!;
          const supplier = 1000n * input + 2000n * acceptedOutput;
          expect(item, JSON.stringify(usage)).toMatchObject({
            inputTokens: validInput ? input - 12n : input,
            cacheReadTokens: validInput ? 7n : 0n,
            cacheWrite5mTokens: validInput ? BigInt(5 - long) : 0n,
            cacheWrite12hTokens: validInput ? BigInt(long) : 0n,
            outputTokens: acceptedOutput,
            reasoningTokens: validOutput ? 3n : 0n,
            customerCostAtoms: 2n * supplier,
            supplierCostAtoms: supplier,
          });
          if (validInput && validOutput) {
            expect(item.pricingSnapshot).not.toHaveProperty("usage_conflict");
          } else
            expect(item.pricingSnapshot).toMatchObject({
              usage_conflict: expect.any(String),
              reported_usage: {
                cached_input_tokens: "7",
                cache_write_tokens: "5",
                reasoning_tokens: "3",
                output_tokens: String(output),
              },
            });
        }
      }
    }
  },
);
