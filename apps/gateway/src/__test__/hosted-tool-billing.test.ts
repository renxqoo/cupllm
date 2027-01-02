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

test.each(
  ["messages", "completed", "failed"].flatMap((status) =>
    [false, true].map((badDuration) => [status, badDuration] as const),
  ),
)(
  "property: MCP calls made before a stream breaks off are billed once (%s, bad duration=%s)",
  async (status, badDuration) => {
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
    if (badDuration) {
      const creation: Json = delivered[0]!;
      const opening = creation.message ?? creation.response;
      opening.usage = { ...opening.usage, audio_seconds: -1 };
    }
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

function hostedEvents(operation: Operation, fault: string): Json[] {
  const bad = (position: string) => (position === fault ? { audio_seconds: -1 } : {});
  if (operation === "gemini")
    return [
      geminiAnswer(urls.slice(0, 1)),
      geminiAnswer(urls.slice(1)),
      geminiAnswer(urls.slice(1), { finishReason: "STOP" }),
    ].map((event, index) => ({
      ...event,
      usageMetadata: { ...event.usageMetadata, ...bad(["start", "middle", "end"][index]!) },
    }));
  if (operation === "messages")
    return claudeEvents(mcpBlocks, bad("end")).map((event: Json) => {
      if (event.message) Object.assign(event.message.usage, bad("start"));
      if (event.content_block?.id === "m2" && fault === "middle")
        return { ...event, usage: bad("middle") };
      return event;
    });
  const output = [
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
  ];
  return [
    {
      type: "response.created",
      response: {
        id: "resp_1",
        status: "in_progress",
        output: [],
        usage: { input_tokens: 5, ...bad("start") },
      },
    },
    ...responsesItems.flatMap((item, output_index) => {
      const done = {
        type: "response.output_item.done",
        output_index,
        item: { ...item, status: item.id === "c2" ? "failed" : "completed" },
      };
      return [
        item.id === "c2" && fault === "middle" ? { ...done, usage: bad("middle") } : done,
        done,
      ];
    }),
    {
      type: "response.completed",
      response: { ...responsesAnswer, output, usage: { ...responsesAnswer.usage, ...bad("end") } },
    },
  ];
}

for (const { operation, preset, dimension, request, path } of cases.filter(
  (entry) => entry.dimension === "mcp_calls" || entry.operation === "gemini",
))
  test.each(["none", "start", "middle", "end"])(
    `property: ${operation} bills both distinct ${dimension} exactly once (duration fault=%s)`,
    async (fault) => {
      const { bodies, settled, send } = serveGateway(
        () => streamed(hostedEvents(operation, fault)),
        {
          preset,
          toolRates: { [dimension]: String(rate) },
        },
      );
      const response = await send(
        operation,
        path(true),
        operation === "gemini"
          ? request
          : { ...request, stream: true, ...(operation === "responses" && { store: false }) },
      );
      const text = await response.text();
      expect(response.status, text).toBe(200);
      expect(text).toContain('"ok"');
      expect(text).toContain(
        operation === "messages"
          ? "message_stop"
          : operation === "responses"
            ? "response.completed"
            : "STOP",
      );
      expect(bodies).toHaveLength(1);
      expect(settled).toMatchObject([
        {
          inputTokens: 5n,
          outputTokens: 7n,
          customerCostAtoms: 138_000n,
          supplierCostAtoms: 119_000n,
        },
      ]);
      expect(Boolean(settled[0]?.pricingSnapshot?.usage_conflict)).toBe(fault !== "none");
    },
  );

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

for (const { operation, preset, dimension, request, path } of cases.filter(
  (entry) => entry.dimension === "mcp_calls",
))
  test.each([true, false])(
    `property: ${operation} replaying a billed MCP identity cannot charge twice (stream=%s)`,
    async (stream) => {
      const blocks = [...mcpUse("m1"), ...mcpBlocks];
      const items = [responsesItems[1]!, ...responsesItems];
      const whole =
        operation === "messages" ? claude(blocks) : { ...responsesAnswer, output: items };
      const events =
        operation === "messages" ? claudeEvents(blocks) : hostedEvents(operation, "none");
      const { settled, send } = serveGateway(
        () => (stream ? streamed(events) : Response.json(whole)),
        { preset, toolRates: { [dimension]: String(rate) } },
      );
      const result = await send(operation, path(stream), {
        ...request,
        stream,
        ...(operation === "responses" && { store: false }),
      });
      expect(result.status).toBe(200);
      const text = await result.text();
      expect(text).toContain(operation === "responses" && !stream ? "c2" : "ok");
      expect(settled.map((item) => item.customerCostAtoms)).toEqual([138_000n]);
    },
  );

for (const { operation, preset, dimension, path, request, whole } of cases.filter(
  (entry) => entry.dimension === "mcp_calls" || entry.operation === "gemini",
))
  test.each(["missing", "invalid"])(
    `property: ${operation} ${dimension} charges survive %s token usage`,
    async (fault) => {
      const field = operation === "gemini" ? "usageMetadata" : "usage";
      const input = operation === "gemini" ? "promptTokenCount" : "input_tokens";
      const answer = {
        ...whole,
        [field]: fault === "missing" ? undefined : { ...whole[field], [input]: -1 },
      };
      async function charge(price: string) {
        const { settled, send } = serveGateway(() => Response.json(answer), {
          preset,
          toolRates: { [dimension]: price },
        });
        const result = await send(operation, path(false), {
          ...request,
          ...(operation === "responses" && { store: false }),
        });
        const text = await result.text();
        expect(result.status, text).toBe(200);
        expect(text).toContain(operation === "responses" ? "c2" : "ok");
        expect(settled).toHaveLength(1);
        return settled[0]!;
      }
      const free = await charge("0");
      const priced = await charge(String(rate));
      expect(priced.customerCostAtoms - free.customerCostAtoms).toBe(100_000n);
      expect(priced.supplierCostAtoms! - free.supplierCostAtoms!).toBe(100_000n);
    },
  );

test.each(["whole", "streamed", "done only"])(
  "property: repeated web and file search IDs count once per tool (%s)",
  async (mode) => {
    const stream = mode !== "whole";
    const output = ["web_search_call", "file_search_call"].flatMap((type) =>
      ["a", "a", "b"].map((id) => ({ type, id, status: "completed" })),
    );
    const response = { ...responsesAnswer, output: mode === "done only" ? [] : output };
    const events = [
      ...output.map((item) => ({ type: "response.output_item.done", output_index: 0, item })),
      { type: "response.completed", response },
    ];
    const { settled, send } = serveGateway(
      () => (stream ? streamed(events) : Response.json(response)),
      {
        preset: "openai",
        toolRates: { web_search_calls: "50000", file_search_calls: "70000" },
      },
    );
    const result = await send("responses", "/v1/responses", {
      input: "hello",
      store: false,
      stream,
      tools: [{ type: "web_search" }, { type: "file_search", vector_store_ids: ["vs_1"] }],
    });
    const text = await result.text();
    expect(result.status, text).toBe(200);
    expect(text).toContain("file_search_call");
    expect(settled).toMatchObject([{ customerCostAtoms: 278_000n, supplierCostAtoms: 259_000n }]);
  },
);

test.each([undefined, 0])(
  "property: MCP completion item_id distinguishes calls with missing item IDs at output_index=%s",
  async (output_index) => {
    const events = hostedEvents("responses", "none").map((event) => {
      if (event.item?.type !== "mcp_call") return event;
      const { id, ...item } = event.item;
      return { ...event, output_index, item_id: id, item };
    });
    const { settled, send } = serveGateway(() => streamed(events), {
      preset: "openai",
      toolRates: { mcp_calls: String(rate) },
    });
    const result = await send("responses", "/v1/responses", {
      ...cases.find((entry) => entry.operation === "responses")!.request,
      stream: true,
      store: false,
    });
    const text = await result.text();
    expect(result.status, text).toBe(200);
    expect(text).toContain('"ok"');
    expect(settled).toMatchObject([{ customerCostAtoms: 138_000n, supplierCostAtoms: 119_000n }]);
  },
);

const anonymous = {
  type: "mcp_call",
  server_label: "demo",
  name: "f",
  arguments: "{}",
  output: "1",
  status: "completed",
};
const identified = { ...anonymous, id: "b", name: "g", output: "2" };

test.each([
  {
    name: "reused slot",
    done: [
      [0, anonymous],
      [0, identified],
    ],
    output: [anonymous, identified],
    calls: 2,
  },
  { name: "reordered sparse slot", done: [[3, anonymous]], output: [anonymous], calls: 1 },
  { name: "late id", done: [[3, anonymous]], output: [{ ...anonymous, id: "a" }], calls: 1 },
  {
    name: "partial terminal snapshot",
    done: [
      [4, anonymous],
      [2, identified],
    ],
    output: [identified],
    calls: 2,
  },
  { name: "different IDs", done: [[0, identified]], output: [{ ...anonymous, id: "a" }], calls: 2 },
])(
  "property: MCP reconciliation counts each call once with $name",
  async ({ done, output, calls }) => {
    const events = [
      ...done.map(([output_index, item]) => ({
        type: "response.output_item.done",
        output_index,
        item,
      })),
      { type: "response.completed", response: { ...responsesAnswer, output } },
    ];
    const { settled, send } = serveGateway(() => streamed(events), {
      preset: "openai",
      toolRates: { mcp_calls: String(rate) },
    });
    const result = await send("responses", "/v1/responses", {
      ...cases.find((entry) => entry.operation === "responses")!.request,
      stream: true,
      store: false,
    });
    const text = await result.text();
    expect(result.status, text).toBe(200);
    expect(text).toContain("response.completed");
    expect(settled.map((item) => [item.customerCostAtoms, item.supplierCostAtoms])).toEqual([
      [38_000n + BigInt(calls * rate), 19_000n + BigInt(calls * rate)],
    ]);
  },
);

const mixedCalls = [1, 2, 4].flatMap((count) =>
  [true, false].flatMap((reverse) =>
    [undefined, 0].map((index) => {
      const named = Array.from({ length: count }, (_, i) => ({ ...identified, id: "id" + i }));
      const items = [anonymous, ...named, anonymous, ...named];
      return {
        label: `anonymous plus ${count} IDs, reverse=${reverse} index=${index}`,
        items: reverse ? items.reverse() : items,
        calls: count + 1,
        index,
      };
    }),
  ),
);

test.each([
  ...mixedCalls,
  { label: "single call", items: [anonymous], calls: 1 },
  { label: "replay with a new cursor", items: [anonymous, anonymous], calls: 1 },
  { label: "two different tools", items: [anonymous, { ...anonymous, name: "g" }], calls: 2 },
  { label: "different named ID after", items: [anonymous, identified], calls: 2 },
  { label: "different named ID before", items: [identified, anonymous], calls: 2 },
  {
    label: "renamed ID replay",
    items: [{ ...anonymous, id: "b" }, identified, anonymous],
    calls: 1,
  },
  { label: "late ID", items: [anonymous, { ...anonymous, id: "later" }], calls: 1 },
])("property: MCP done without an ID bills $label", async (sample) => {
  const { items, calls } = sample;
  const output = [
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
  ];
  const events = [
    ...items.map((item, sequence_number) => ({
      type: "response.output_item.done",
      output_index: "index" in sample ? sample.index : undefined,
      sequence_number,
      item,
    })),
    { type: "response.completed", response: { ...responsesAnswer, output } },
  ];
  const { settled, send } = serveGateway(() => streamed(events), {
    preset: "openai",
    toolRates: { mcp_calls: String(rate) },
  });
  const result = await send("responses", "/v1/responses", {
    ...cases.find((entry) => entry.operation === "responses")!.request,
    stream: true,
    store: false,
  });
  const text = await result.text();
  expect(result.status, text).toBe(200);
  expect(text).toContain('"ok"');
  expect(text).toContain("response.completed");
  expect(settled.map((item) => [item.customerCostAtoms, item.supplierCostAtoms])).toEqual([
    [38_000n + BigInt(calls * rate), 19_000n + BigInt(calls * rate)],
  ]);
});

test.each([0, 1, 2])(
  "property: Messages start snapshot and repeated blocks bill each MCP ID once (%i initial calls, no token usage)",
  async (count) => {
    const opening = mcpBlocks.slice(0, 2 * count);
    const request = cases.find(
      (c) => c.operation === "messages" && c.dimension === "mcp_calls",
    )!.request;
    for (const replay of [true, false]) {
      const events = claudeEvents(replay ? mcpBlocks : mcpBlocks.slice(2 * count)).map(
        (event: Json) => {
          if (event.message)
            return { ...event, message: { ...event.message, usage: undefined, content: opening } };
          return { ...event, usage: undefined };
        },
      );
      async function amount(price: number) {
        const { settled, send } = serveGateway(() => streamed(events), {
          preset: "anthropic",
          toolRates: { mcp_calls: String(price) },
        });
        const result = await send("messages", "/v1/messages", { ...request, stream: true });
        const text = await result.text();
        expect(result.status, text).toBe(200);
        expect(text).toContain('"ok"');
        expect(text).toContain("message_stop");
        expect(settled).toHaveLength(1);
        return settled[0]!.customerCostAtoms;
      }
      expect((await amount(rate)) - (await amount(0)), `count=${count} replay=${replay}`).toBe(
        100_000n,
      );
    }
  },
);
