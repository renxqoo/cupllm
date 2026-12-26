import { afterEach, expect, test } from "bun:test";
import type { SettlementBatcher, SettlementItem } from "@gateway/billing";
import type { Operation } from "@gateway/ai/values";
import type { PriceModifier } from "@gateway/kernel";
import { proxyCountTokensRequest, proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

type Json = Record<string, ReturnType<typeof JSON.parse>>;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(
  reply: () => Response,
  options: Omit<Parameters<typeof makeGatewayUnitFixture>[0], "upstreamBaseUrl">,
) {
  const bodies: Json[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bodies.push((await request.json()) as Json);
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
  const fixture = makeGatewayUnitFixture({
    ...options,
    batcher,
    upstreamBaseUrl: `http://127.0.0.1:${server.port}`,
  });
  cleanups.push(fixture.close, () => void server.stop(true));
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
  const count = (body: Json) =>
    proxyCountTokensRequest({
      deps: fixture.deps,
      protocol: "messages",
      request: new Request("http://gw.local/v1/messages/count_tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model: fixture.model.publicId, ...body }),
      }),
    });
  const holds = async () =>
    (await fixture.quotaGuard.inspectOrgState(fixture.apiKeyRecord.organizationId))?.holdsCount;
  return { bodies, settled, send, count, holds };
}

const claude = (content: Json[], usage: Json = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude",
  content,
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 5, output_tokens: 7, ...usage },
});
const chatReply = () =>
  Response.json({
    id: "c1",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  });
const pdf = {
  type: "document",
  source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQ=" },
};

test("symptom: a Messages PDF is refused by an OpenAI channel that accepts PDFs", async () => {
  const { bodies, send } = setup(chatReply, { preset: "openai" });
  const response = await send("messages", "/v1/messages", {
    max_tokens: 16,
    messages: [{ role: "user", content: [pdf] }],
  });
  expect(response.status).toBe(200);
  expect(bodies[0]!.messages[0].content).toEqual([
    {
      type: "file",
      file: { filename: "document.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQ=" },
    },
  ]);
});

const search = { web_search_options: {}, messages: [{ role: "user", content: "news" }] };

test("symptom: a converted web search runs upstream but its calls are not billed", async () => {
  const reply = () =>
    Response.json(
      claude(
        [
          { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } },
          { type: "web_search_tool_result", tool_use_id: "s1", content: [] },
          { type: "text", text: "ok" },
        ],
        { server_tool_use: { web_search_requests: 2 } },
      ),
    );
  const { bodies, settled, send } = setup(reply, { preset: "anthropic", webSearchRate: "50000" });
  const input = [{ role: "user", content: "news" }];
  const response = await send("responses", "/v1/responses", {
    input,
    max_tool_calls: 3,
    max_output_tokens: 64,
    tools: [{ type: "web_search" }],
  });
  expect(await response.json()).toMatchObject({ output: [{ type: "web_search_call" }, {}] });
  expect(bodies[0]!.tools).toEqual([
    { type: "web_search_20250305", name: "web_search", max_uses: 3 },
  ]);
  expect(settled).toHaveLength(1);
  expect(settled[0]!.customerCostAtoms).toBe(BigInt(5 * 2000 + 7 * 4000 + 2 * 50000));
});

test("a streamed converted web search bills the searches reported upstream", async () => {
  const events = [
    { type: "message_start", message: { ...claude([]), stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 7, server_tool_use: { web_search_requests: 2 } },
    },
    { type: "message_stop" },
  ];
  const { settled, send } = setup(
    () =>
      new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      }),
    { preset: "anthropic", webSearchRate: "50000" },
  );
  const response = await send("chat", "/v1/chat/completions", { ...search, stream: true });
  expect(await response.text()).toContain("[DONE]");
  expect(settled.map((item) => item.customerCostAtoms)).toEqual([
    BigInt(5 * 2000 + 7 * 4000 + 2 * 50000),
  ]);
});

test("a web search without a configured price never reaches the upstream", async () => {
  const { bodies, send } = setup(() => Response.json(claude([{ type: "text", text: "ok" }])), {
    preset: "anthropic",
  });
  const response = await send("chat", "/v1/chat/completions", search);
  expect(response.status).toBe(422);
  expect(bodies).toHaveLength(0);
});

const ask = { max_tokens: 64, messages: [{ role: "user", content: "news" }] };
const claudeSearch = { tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }] };
const searchedReply = () =>
  Response.json(
    claude([{ type: "text", text: "ok" }], { server_tool_use: { web_search_requests: 2 } }),
  );
const modifier = (match: PriceModifier["match"]): PriceModifier => ({
  id: "01960000-0000-7000-8000-000000000051",
  layer: "PRODUCT",
  kind: "MULTIPLIER",
  stacking: "MULTIPLY",
  priority: 1,
  enabled: true,
  match: { side: "CUSTOMER", ...match },
  multiplier: { numerator: "2", denominator: "1" },
});
const tokenCost = 5 * 2000 + 7 * 4000;

test("symptom: an unpriced web search on a native route runs upstream for free", async () => {
  const requests = [
    ["anthropic", "messages", "/v1/messages", { ...ask, ...claudeSearch }],
    ["openai", "responses", "/v1/responses", { input: "news", tools: [{ type: "web_search" }] }],
    ["openai", "chat", "/v1/chat/completions", search],
    [
      "gemini",
      "gemini",
      "/v1beta/models/gpt-4o:generateContent",
      { contents: [{ role: "user", parts: [{ text: "news" }] }], tools: [{ googleSearch: {} }] },
    ],
  ] as const;
  for (const [preset, operation, path, body] of requests)
    for (const stream of [false, true]) {
      const { bodies, settled, send } = setup(searchedReply, { preset });
      const response = await send(operation, path, { ...body, stream });
      const label = `${operation} stream=${stream}`;
      expect(response.status, label).toBe(422);
      expect(JSON.stringify(await response.json()), label).toContain("billing dimension");
      expect(bodies, label).toHaveLength(0);
      expect(settled, label).toHaveLength(0);
    }
});

test("a priced web search on a native route is forwarded unchanged and billed per call", async () => {
  const { bodies, settled, send } = setup(searchedReply, {
    preset: "anthropic",
    webSearchRate: "50000",
  });
  const response = await send("messages", "/v1/messages", { ...ask, ...claudeSearch });
  expect(response.status).toBe(200);
  expect(bodies[0]!.tools).toEqual(claudeSearch.tools);
  expect(settled.map((item) => item.customerCostAtoms)).toEqual([BigInt(tokenCost + 2 * 50000)]);
});

test("a web search explicitly priced at zero is allowed", async () => {
  const { settled, send } = setup(searchedReply, { preset: "anthropic", webSearchRate: "0" });
  const response = await send("messages", "/v1/messages", { ...ask, ...claudeSearch });
  expect(response.status).toBe(200);
  expect(settled.map((item) => item.customerCostAtoms)).toEqual([BigInt(tokenCost)]);
});

test("a server tool that has no billing dimension is refused on a native route", async () => {
  const { bodies, send } = setup(searchedReply, { preset: "anthropic", webSearchRate: "50000" });
  const tools = [{ type: "web_fetch_20250910", name: "web_fetch" }];
  expect((await send("messages", "/v1/messages", { ...ask, tools })).status).toBe(422);
  expect(bodies).toHaveLength(0);
});

test("a disabled web search and client tools need no search price", async () => {
  const clientTools = [
    { name: "read", input_schema: { type: "object" } },
    { type: "bash_20250124", name: "bash" },
  ];
  for (const extra of [
    { ...claudeSearch, tool_choice: { type: "none" } },
    { tools: clientTools },
  ]) {
    const { bodies, send } = setup(searchedReply, { preset: "anthropic" });
    expect((await send("messages", "/v1/messages", { ...ask, ...extra })).status).toBe(200);
    expect(bodies).toHaveLength(1);
  }
});

test("symptom: unpriced priority and fast options on a native route cost the standard price", async () => {
  for (const [extra, match] of [
    [{ service_tier: "priority" }, { service_tier: "priority" }],
    [{ speed: "fast" }, { attrs: { speed: "fast" } }],
    [{ inference_geo: "us" }, { attrs: { inference_geo: "us" } }],
  ] as const) {
    const label = JSON.stringify(extra);
    const body = { ...ask, ...extra };
    const reply = () => Response.json(claude([{ type: "text", text: "ok" }]));
    const unpriced = setup(reply, { preset: "anthropic" });
    expect((await unpriced.send("messages", "/v1/messages", body)).status, label).toBe(422);
    expect(unpriced.bodies, label).toHaveLength(0);

    const otherPrice = setup(reply, { preset: "anthropic", customerModifiers: [modifier({})] });
    expect((await otherPrice.send("messages", "/v1/messages", body)).status, label).toBe(422);

    const priced = setup(reply, { preset: "anthropic", customerModifiers: [modifier(match)] });
    expect((await priced.send("messages", "/v1/messages", body)).status, label).toBe(200);
    expect(priced.bodies[0], label).toMatchObject(extra);
    expect(
      priced.settled.map((item) => item.customerCostAtoms),
      label,
    ).toEqual([BigInt(tokenCost * 2)]);
  }
});

test("symptom: a priority price is charged although conversion dropped the option", async () => {
  const reply = () => Response.json(claude([{ type: "text", text: "ok" }]));
  const body = { messages: ask.messages, service_tier: "priority" };
  const customerModifiers = [modifier({ service_tier: "priority" })];
  const priced = setup(reply, { preset: "anthropic", customerModifiers });
  expect((await priced.send("chat", "/v1/chat/completions", body)).status).toBe(422);
  expect(priced.bodies).toHaveLength(0);

  const unpriced = setup(reply, { preset: "anthropic" });
  const response = await unpriced.send("chat", "/v1/chat/completions", body);
  expect(response.status).toBe(200);
  expect(response.headers.get("x-gateway-dropped-fields")).toContain("service_tier");
  expect(unpriced.settled.map((item) => item.customerCostAtoms)).toEqual([BigInt(tokenCost)]);
});

test("default service tiers need no extra price", async () => {
  for (const service_tier of ["auto", "standard_only", null]) {
    const { send } = setup(searchedReply, { preset: "anthropic" });
    const response = await send("messages", "/v1/messages", { ...ask, service_tier });
    expect(response.status, String(service_tier)).toBe(200);
  }
});

test("prices set through a formula or a price matrix allow the option", async () => {
  const formula = (expr: string) => ({
    rates: {},
    formula: { version: 1 as const, mode: "expression" as const, expr },
  });
  for (const [extra, customerCard] of [
    [
      { service_tier: "priority" },
      formula('ctx.service_tier == "priority" ? output_tokens * 0.002 : output_tokens * 0.001'),
    ],
    [
      { speed: "fast" },
      {
        matrix: [
          {
            match: { speed: "fast" },
            rates: { output_tokens: { numerator: "9000", denominator: "1" } },
          },
        ],
      },
    ],
  ] as const) {
    const { send } = setup(() => Response.json(claude([{ type: "text", text: "ok" }])), {
      preset: "anthropic",
      customerCard: customerCard as NonNullable<Parameters<typeof setup>[1]["customerCard"]>,
    });
    const response = await send("messages", "/v1/messages", { ...ask, ...extra });
    expect(response.status, JSON.stringify(extra)).toBe(200);
  }
});

const email = "alice.private@example.com";

test("symptom: redacted reasoning leaks through thinking_blocks", async () => {
  const thinking = `Contact ${email} first`;
  const content = [
    { type: "thinking", thinking, signature: "sig" },
    { type: "text", text: "ok" },
  ];
  const events = [
    { type: "message_start", message: { ...claude([]), stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];
  const sse = () =>
    new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  for (const stream of [false, true]) {
    const reply = stream ? sse : () => Response.json(claude(content));
    const body = { stream, messages: [{ role: "user", content: "hi" }] };
    const open = setup(reply, { preset: "anthropic" });
    const plain = await (await open.send("chat", "/v1/chat/completions", body)).text();
    expect(plain, `stream=${stream}`).toContain('"thinking_blocks"');
    expect(plain, `stream=${stream}`).toContain(email);
    const guarded = setup(reply, { preset: "anthropic", piiMode: "redact" });
    const safe = await (await guarded.send("chat", "/v1/chat/completions", body)).text();
    expect(safe, `stream=${stream}`).toContain("Contact");
    expect(safe, `stream=${stream}`).not.toContain(email);
  }
});

test("symptom: personal data in text documents and search results skips redaction", async () => {
  const { bodies, send } = setup(chatReply, { preset: "openai", piiMode: "redact" });
  const note = `Contact ${email} first`;
  const response = await send("messages", "/v1/messages", {
    max_tokens: 16,
    messages: [
      {
        role: "user",
        content: [
          { type: "document", source: { type: "text", media_type: "text/plain", data: note } },
          {
            type: "document",
            source: { type: "content", content: [{ type: "text", text: note }] },
          },
          {
            type: "search_result",
            source: "https://a.example",
            title: note,
            content: [{ type: "text", text: note }],
          },
        ],
      },
    ],
  });
  expect(response.status).toBe(200);
  const sent = JSON.stringify(bodies[0]);
  expect(sent.split("Contact")).toHaveLength(5);
  expect(sent).not.toContain(email);
});

test("symptom: a background stream that cannot be opened keeps its reservation", async () => {
  const { bodies, send, holds } = setup(chatReply, { preset: "openai" });
  const response = await send("responses", "/v1/responses", {
    input: "hi",
    background: true,
    stream: true,
  });
  expect(response.ok).toBe(false);
  expect(bodies).toEqual([]);
  expect(await holds()).toBe(0);
});

test("symptom: counting tokens sends personal data upstream that the request itself would redact", async () => {
  const body = { messages: [{ role: "user", content: `Contact ${email} first` }] };
  const reply = () => Response.json({ input_tokens: 9 });
  const open = setup(reply, { preset: "anthropic" });
  expect((await open.count(body)).status).toBe(200);
  expect(JSON.stringify(open.bodies)).toContain(email);
  const guarded = setup(reply, { preset: "anthropic", piiMode: "redact" });
  const counted = await guarded.count(body);
  expect(await counted.json()).toEqual({ input_tokens: 9 });
  expect(JSON.stringify(guarded.bodies)).toContain("Contact");
  expect(JSON.stringify(guarded.bodies)).not.toContain(email);
});

test("symptom: a tool call comes back under the name rewritten for the upstream", async () => {
  const name = "files.read/v2";
  const toolBody = {
    messages: [{ role: "user", content: "go" }],
    tools: [{ type: "function", function: { name, parameters: { type: "object" } } }],
  };
  const sentName = (bodies: Json[]): string => bodies[0]!.tools[0].name;
  let bodies: Json[] = [];
  const unary = setup(
    () =>
      Response.json({
        ...claude([{ type: "tool_use", id: "t1", name: sentName(bodies), input: { a: 1 } }]),
        stop_reason: "tool_use",
      }),
    { preset: "anthropic" },
  );
  bodies = unary.bodies;
  const response = await unary.send("chat", "/v1/chat/completions", toolBody);
  const reply = (await response.json()) as Json;
  expect(sentName(bodies)).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
  expect(reply.choices[0].message.tool_calls[0].function).toEqual({ name, arguments: '{"a":1}' });

  const streamed = setup(
    () => {
      const events = [
        { type: "message_start", message: { ...claude([]), stop_reason: null } },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "t1", name: sentName(bodies), input: {} },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: "{}" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 7 },
        },
        { type: "message_stop" },
      ];
      return new Response(
        events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    { preset: "anthropic" },
  );
  bodies = streamed.bodies;
  const stream = await streamed.send("chat", "/v1/chat/completions", { ...toolBody, stream: true });
  const wire = await stream.text();
  expect(wire).toContain(JSON.stringify(name));
  expect(wire).not.toContain(sentName(bodies));
});
