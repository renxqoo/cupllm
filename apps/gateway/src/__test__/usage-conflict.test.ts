import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { SettlementBatcher, SettlementItem } from "@gateway/billing";
import type { Operation } from "@gateway/ai/values";
import { proxyInferenceRequest } from "../proxy.ts";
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
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  cleanups.push(
    fixture.close,
    () => void server.stop(true),
    () => warn.mockRestore(),
  );
  const send = (operation: Operation, path: string, body: Json) =>
    proxyInferenceRequest({
      deps: fixture.deps,
      operation,
      request: new Request(`http://gw.local${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model: fixture.model.publicId, ...body }),
      }),
    });
  return { settled, send, warn, fixture, calls: () => calls };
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
  ["responses", "/v1/responses", { input: "hi" }],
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
        expect(String(fx.warn.mock.calls[0]?.[0])).toContain("upstream_usage_conflict");
      });

  test.each(conversations)(
    "property: unary %s keeps input-only evidence and estimates the delivered output",
    async (operation, path, body) => {
      let prompt_tokens = 1;
      const fx = setup(() => chatUnary({ prompt_tokens }), "deepseek");
      for (const input of [1, 50, 203]) {
        prompt_tokens = input;
        const response = await fx.send(operation, path, body);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain(answer);
        const item = fx.settled.at(-1)!;
        expect(item.inputTokens).toBe(BigInt(input));
        expect(item.outputTokens).toBeGreaterThanOrEqual(1n);
        expect(item.outputTokens).toBeLessThanOrEqual(BigInt(answer.length));
      }
      expect(fx.settled).toHaveLength(3);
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
    expect(fx.warn).not.toHaveBeenCalled();
    expect(fx.fixture.deps.metrics.renderPrometheus()).not.toContain("usage_conflicts_total");
  });
});
