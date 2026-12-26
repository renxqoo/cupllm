import { afterEach, expect, test } from "bun:test";
import type { SettlementBatcher, SettlementItem } from "@gateway/billing";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

type Json = Record<string, unknown>;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const input = '*** "patch"\n中文';
const usage = { input_tokens: 5, output_tokens: 9 };

function claudeAnswer(name: string, args: Json): Response {
  return Response.json({
    id: "m1",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "tool_use", id: "toolu_1", name, input: args }],
    stop_reason: "tool_use",
    usage,
  });
}

function claudeStream(name: string, args: Json): Response {
  const json = JSON.stringify(args);
  const events = [
    {
      type: "message_start",
      message: { id: "m1", type: "message", role: "assistant", content: [], usage },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_1", name, input: {} },
    },
    ...[json.slice(0, 7), json.slice(7)].map((partial_json) => ({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json },
    })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function ask(name: string, args: Json, stream: boolean, body: Json) {
  const received: Json[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      received.push((await request.json()) as Json);
      return stream ? claudeStream(name, args) : claudeAnswer(name, args);
    },
  });
  cleanups.push(() => void server.stop(true));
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
  const fixture = makeGatewayUnitFixture({
    batcher,
    preset: "anthropic",
    upstreamBaseUrl: `http://127.0.0.1:${server.port}`,
  });
  cleanups.push(fixture.close);
  const response = await proxyInferenceRequest({
    deps: fixture.deps,
    operation: "chat",
    request: new Request("http://gw.local/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: fixture.model.publicId,
        messages: [{ role: "user", content: "hi" }],
        stream,
        ...body,
      }),
    }),
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const frames = stream
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)))
    : [JSON.parse(text)];
  const choices = frames.flatMap((frame) => frame.choices);
  return {
    received,
    settled,
    messages: choices.map((choice) => choice.delta ?? choice.message),
    finish: choices.at(-1).finish_reason,
  };
}

test.each([
  ["whole", false],
  ["streamed", true],
])(
  "a custom tool call from Claude reaches a Chat client %s and is billed",
  async (_name, stream) => {
    const { received, settled, messages, finish } = await ask("patch", { input }, stream, {
      tools: [{ type: "custom", custom: { name: "patch" } }],
    });
    expect(received).toHaveLength(1);
    expect(received[0]!.tools).toMatchObject([{ name: "patch" }]);
    const calls = messages.flatMap((message) => message.tool_calls ?? []);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      id: "toolu_1",
      type: "custom",
      custom: { name: "patch", input },
    });
    expect(finish).toBe("tool_calls");
    expect(settled).toHaveLength(1);
    expect(settled[0]!.customerCostAtoms).toBeGreaterThan(0n);
  },
);

test.each([
  ["whole", false],
  ["streamed", true],
])("a tool call from Claude reaches a client that sent functions %s", async (_name, stream) => {
  const { received, settled, messages, finish } = await ask("lookup", { q: "北京" }, stream, {
    functions: [{ name: "lookup", parameters: { type: "object", properties: {} } }],
    function_call: "auto",
  });
  expect(received).toHaveLength(1);
  const calls = messages.flatMap((message) => message.function_call ?? []);
  expect(calls[0].name).toBe("lookup");
  expect(JSON.parse(calls.map((call) => call.arguments).join(""))).toEqual({ q: "北京" });
  expect(messages.some((message) => message.tool_calls)).toBe(false);
  expect(finish).toBe("function_call");
  expect(settled).toHaveLength(1);
});
