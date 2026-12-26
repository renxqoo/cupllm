import { afterEach, describe, expect, test } from "bun:test";
import type { HostedToolDimension, Operation } from "@gateway/ai/values";
import { releaseGateways, serveGateway, type Json } from "./upstream-fixture.ts";

afterEach(releaseGateways);

type Case = {
  name: string;
  preset: "anthropic" | "openai" | "gemini";
  operation: Operation;
  path: (stream: boolean) => string;
  dimension: HostedToolDimension;
  request: Json;
  calls: number;
  whole: Json;
  events: Json[];
};

const rate = 50_000;
const tokenCost = 5 * 2000 + 7 * 4000;
const messages = [{ role: "user", content: "read https://example.com" }];
const claude = (content: Json[], usage: Json = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude",
  content,
  stop_reason: "end_turn",
  usage: { input_tokens: 5, output_tokens: 7, ...usage },
});
const claudeEvents = (content: Json[], usage: Json = {}) => [
  {
    type: "message_start",
    message: { ...claude([]), stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } },
  },
  ...content.flatMap((block, index) => [
    { type: "content_block_start", index, content_block: block },
    { type: "content_block_stop", index },
  ]),
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 7, ...usage },
  },
  { type: "message_stop" },
];
const mcpUse = (id: string) => [
  { type: "mcp_tool_use", id, name: "echo", server_name: "demo", input: {} },
  { type: "mcp_tool_result", tool_use_id: id, is_error: false, content: [] },
];
const mcpBlocks = [...mcpUse("m1"), ...mcpUse("m2"), { type: "text", text: "ok" }];
const fetchUsage = { server_tool_use: { web_search_requests: 0, web_fetch_requests: 3 } };
const mcpServers = [{ type: "url", url: "https://mcp.example.com", name: "demo" }];

const responsesItems = [
  { type: "mcp_list_tools", id: "l1", server_label: "demo", tools: [] },
  { type: "mcp_call", id: "c1", server_label: "demo", name: "a", arguments: "{}", output: "1" },
  { type: "mcp_call", id: "c2", server_label: "demo", name: "a", arguments: "{}", output: "2" },
  { type: "mcp_approval_request", id: "r1", server_label: "demo", name: "b", arguments: "{}" },
];
const responsesAnswer = {
  id: "resp_1",
  object: "response",
  status: "completed",
  output: responsesItems,
  usage: { input_tokens: 5, output_tokens: 7, total_tokens: 12 },
};

const geminiAnswer = (urls: string[], extra: Json = {}) => ({
  candidates: [
    {
      index: 0,
      content: { role: "model", parts: [{ text: "ok" }] },
      urlContextMetadata: {
        urlMetadata: urls.map((retrievedUrl) => ({
          retrievedUrl,
          urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS",
        })),
      },
      ...extra,
    },
  ],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7, totalTokenCount: 12 },
});
const urls = ["https://example.com/a", "https://example.com/b"];

const cases: Case[] = [
  {
    name: "Claude web fetch",
    preset: "anthropic",
    operation: "messages",
    path: () => "/v1/messages",
    dimension: "web_fetch_calls",
    request: {
      max_tokens: 64,
      messages,
      tools: [{ type: "web_fetch_20250910", name: "web_fetch", max_uses: 4 }],
    },
    calls: 3,
    whole: claude([{ type: "text", text: "ok" }], fetchUsage),
    events: claudeEvents([{ type: "text", text: "" }], fetchUsage),
  },
  {
    name: "Claude MCP",
    preset: "anthropic",
    operation: "messages",
    path: () => "/v1/messages",
    dimension: "mcp_calls",
    request: {
      max_tokens: 64,
      messages,
      mcp_servers: mcpServers,
      tools: [{ type: "mcp_toolset", mcp_server_name: "demo" }],
    },
    calls: 2,
    whole: claude(mcpBlocks),
    events: claudeEvents(mcpBlocks),
  },
  {
    name: "Responses MCP",
    preset: "openai",
    operation: "responses",
    path: () => "/v1/responses",
    dimension: "mcp_calls",
    request: {
      input: "hi",
      max_output_tokens: 64,
      tools: [{ type: "mcp", server_label: "demo", server_url: "https://mcp.example.com" }],
    },
    calls: 2,
    whole: responsesAnswer,
    events: [
      {
        type: "response.created",
        response: { ...responsesAnswer, status: "in_progress", output: [] },
      },
      ...responsesItems.map((item, output_index) => ({
        type: "response.output_item.done",
        output_index,
        item,
      })),
      { type: "response.completed", response: responsesAnswer },
    ],
  },
  {
    name: "Gemini URL context",
    preset: "gemini",
    operation: "gemini",
    path: (stream) =>
      `/v1beta/models/gpt-4o:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
    dimension: "web_fetch_calls",
    request: {
      contents: [{ role: "user", parts: [{ text: "read" }] }],
      tools: [{ urlContext: {} }],
    },
    calls: 2,
    whole: geminiAnswer(urls, { finishReason: "STOP" }),
    events: [geminiAnswer(urls.slice(0, 1)), geminiAnswer(urls, { finishReason: "STOP" })],
  },
];

function streamed(events: Json[]): Response {
  const frames = events.map(
    (event) => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
  );
  return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
}

describe.each(cases)(
  "$name",
  ({ preset, operation, path, dimension, request, calls, whole, events }) => {
    describe.each([
      ["whole", false],
      ["streamed", true],
    ])("%s", (_name, stream) => {
      const body = operation === "gemini" ? request : { ...request, stream };
      const reply = () => (stream ? streamed(events) : Response.json(whole));

      test("is refused before the upstream call without a price", async () => {
        const { bodies, settled, send } = serveGateway(reply, { preset });
        const response = await send(operation, path(stream), body);
        expect(response.status).toBe(422);
        expect(await response.text()).toContain("billing dimension");
        expect(bodies).toHaveLength(0);
        expect(settled).toHaveLength(0);
      });

      test("is forwarded unchanged and billed for every call", async () => {
        const { bodies, settled, send } = serveGateway(reply, {
          preset,
          toolRates: { [dimension]: String(rate) },
        });
        const response = await send(operation, path(stream), body);
        const text = await response.text();
        expect(response.status, text).toBe(200);
        expect(bodies[0]!.tools).toEqual(request.tools);
        expect(settled.map((item) => item.customerCostAtoms)).toEqual([
          BigInt(tokenCost + calls * rate),
        ]);
      });
    });
  },
);

test("symptom: Claude mcp_servers without a toolset ran upstream for free", async () => {
  const body = { max_tokens: 64, messages, mcp_servers: mcpServers };
  const reply = () => Response.json(claude(mcpBlocks));
  const unpriced = serveGateway(reply, { preset: "anthropic" });
  expect((await unpriced.send("messages", "/v1/messages", body)).status).toBe(422);
  expect(unpriced.bodies).toHaveLength(0);

  const empty = await unpriced.send("messages", "/v1/messages", { ...body, mcp_servers: [] });
  expect(empty.status).toBe(200);

  const priced = serveGateway(reply, { preset: "anthropic", toolRates: { mcp_calls: "50000" } });
  expect((await priced.send("messages", "/v1/messages", body)).status).toBe(200);
  expect(priced.settled.map((item) => item.customerCostAtoms)).toEqual([
    BigInt(tokenCost + 2 * rate),
  ]);
});

test("a price for one server tool does not authorize another", async () => {
  const { bodies, send } = serveGateway(() => Response.json(claude([])), {
    preset: "anthropic",
    toolRates: { web_fetch_calls: "50000" },
  });
  const body = { max_tokens: 64, messages, mcp_servers: mcpServers };
  expect((await send("messages", "/v1/messages", body)).status).toBe(422);
  expect(bodies).toHaveLength(0);
});

test.each(["messages", "completed", "failed"] as const)(
  "property: MCP calls made before a stream breaks off are billed once (%s)",
  async (status) => {
    const responses = cases.find((item) => item.operation === "responses")!;
    const delivered =
      status === "messages"
        ? [
            ...claudeEvents(mcpBlocks).slice(0, 10),
            { type: "content_block_start", index: 4, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 4,
              delta: { type: "text_delta", text: "partial" },
            },
          ]
        : [
            {
              type: "response.created",
              response: { id: "resp_1", status: "in_progress", output: [] },
            },
            ...responsesItems.flatMap((item, output_index) => {
              const event = {
                type: "response.output_item.done",
                output_index,
                item: { ...item, status },
              };
              return [event, event];
            }),
            {
              type: "response.output_text.delta",
              output_index: 4,
              content_index: 0,
              delta: "partial",
            },
          ];
    const run = async (toolRates: Partial<Record<HostedToolDimension, string>>) => {
      const { promise: received, resolve: breakOff } = Promise.withResolvers<void>();
      const reply = () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(await streamed(delivered).bytes());
              await received;
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      const { settled, send } = serveGateway(reply, {
        preset: status === "messages" ? "anthropic" : "openai",
        toolRates,
      });
      const response =
        status === "messages"
          ? await send("messages", "/v1/messages", {
              max_tokens: 64,
              messages,
              mcp_servers: mcpServers,
              stream: true,
            })
          : await send("responses", "/v1/responses", {
              ...responses.request,
              store: false,
              stream: true,
            });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      breakOff();
      while (!(await reader.read()).done);
      expect(settled).toHaveLength(1);
      return settled[0]!.customerCostAtoms;
    };
    const free = await run({ mcp_calls: "0" });
    expect((await run({ mcp_calls: String(rate) })) - free).toBe(BigInt(2 * rate));
  },
);

test.each(["mcp-client-2025-11-20", "mcp-client-2026-09-15", "mcp-client-2026-11-21"])(
  "symptom: the current MCP beta header %s never reached Claude",
  async (beta) => {
    const { requestHeaders, send } = serveGateway(() => Response.json(claude(mcpBlocks)), {
      preset: "anthropic",
      toolRates: { mcp_calls: "1" },
    });
    const body = { max_tokens: 64, messages, mcp_servers: mcpServers };
    await send("messages", "/v1/messages", body, { "anthropic-beta": beta });
    expect(requestHeaders[0]!.get("anthropic-beta")).toContain(beta);
  },
);

test("usage that contradicts itself still bills the server tool calls", async () => {
  const usage = { input_tokens: 5, output_tokens: 7, total_tokens: 99 };
  const { settled, send } = serveGateway(() => Response.json({ ...responsesAnswer, usage }), {
    preset: "openai",
    toolRates: { mcp_calls: String(rate) },
  });
  const tools = [{ type: "mcp", server_label: "demo", server_url: "https://mcp.example.com" }];
  const response = await send("responses", "/v1/responses", { input: "hi", tools });
  expect(response.status).toBe(200);
  expect(settled.map((item) => item.customerCostAtoms)).toEqual([BigInt(tokenCost + 2 * rate)]);
});

test.each(cases)(
  "property: unused $dimension pricing cannot block a plain request",
  async ({ preset, operation, path, dimension, request }) => {
    const body =
      operation === "messages"
        ? { messages, max_tokens: 64 }
        : operation === "responses"
          ? { input: "hello", max_output_tokens: 64, store: false }
          : { contents: request.contents };
    const answer =
      operation === "messages"
        ? claude([{ type: "text", text: "ok" }])
        : operation === "responses"
          ? { ...responsesAnswer, output: [] }
          : geminiAnswer([], { finishReason: "STOP" });
    const { bodies, settled, send } = serveGateway(() => Response.json(answer), {
      preset,
      toolRates: { [dimension]: "120000000" },
    });
    const res = await send(operation, path(false), body);
    expect(res.status, await res.text()).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(settled.map((item) => item.customerCostAtoms)).toEqual([BigInt(tokenCost)]);
  },
);
