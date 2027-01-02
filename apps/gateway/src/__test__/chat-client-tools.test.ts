import { afterEach, expect, test } from "bun:test";
import { releaseGateways, serveGateway, type Json } from "./upstream-fixture.ts";

afterEach(releaseGateways);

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
  const {
    bodies: received,
    settled,
    send,
  } = serveGateway(() => (stream ? claudeStream(name, args) : claudeAnswer(name, args)), {
    preset: "anthropic",
  });
  const response = await send("chat", "/v1/chat/completions", {
    messages: [{ role: "user", content: "hi" }],
    stream,
    ...body,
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
    expect(settled.map((item) => item.customerCostAtoms)).toEqual([46_000n]);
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

function chatAnswer(name: string, args: string, stream: boolean): Response {
  const usage = { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 };
  const base = { id: "c1", model: "m", created: 1 };
  const call = { id: "call_1", type: "function" };
  if (!stream)
    return Response.json({
      ...base,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ ...call, function: { name, arguments: args } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage,
    });
  const choices = [
    { delta: { role: "assistant", tool_calls: [{ index: 0, ...call, function: { name } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, 5) } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] } },
    { delta: {}, finish_reason: "tool_calls" },
  ].map((choice) => ({ ...base, choices: [{ index: 0, finish_reason: null, ...choice }] }));
  return new Response(
    [...choices, { ...base, choices: [], usage }]
      .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
      .join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function askDeepseek(name: string, args: string, stream: boolean, body: Json) {
  const gateway = serveGateway(() => chatAnswer(name, args, stream), { preset: "deepseek" });
  const response = await gateway.send("chat", "/v1/chat/completions", { stream, ...body });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const choices = text
    .split("\n")
    .map((line) => line.replace(/^data: /, ""))
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => JSON.parse(line).choices);
  return {
    sent: gateway.bodies[0]!,
    settled: gateway.settled,
    messages: choices.map((choice) => choice.delta ?? choice.message),
    finish: choices.at(-1).finish_reason,
  };
}

test.each([
  ["whole", false],
  ["streamed", true],
])(
  "symptom: legacy functions are silently ignored by a Chat upstream that only knows tools, %s",
  async (_name, stream) => {
    const { sent, settled, messages, finish } = await askDeepseek(
      "lookup",
      '{"q":"北京"}',
      stream,
      {
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            function_call: { name: "lookup", arguments: '{"q":"x"}' },
          },
          { role: "function", name: "lookup", content: "old" },
        ],
        functions: [{ name: "lookup", parameters: { type: "object", properties: {} } }],
      },
    );
    expect(sent).not.toHaveProperty("functions");
    expect(sent.tools).toMatchObject([{ type: "function", function: { name: "lookup" } }]);
    const [, called, answered] = sent.messages;
    expect(called.tool_calls[0].function).toEqual({ name: "lookup", arguments: '{"q":"x"}' });
    expect(answered).toMatchObject({ role: "tool", tool_call_id: called.tool_calls[0].id });
    const calls = messages.flatMap((message) => message.function_call ?? []);
    expect(calls[0].name).toBe("lookup");
    expect(JSON.parse(calls.map((call) => call.arguments ?? "").join(""))).toEqual({ q: "北京" });
    expect(messages.some((message) => message.tool_calls)).toBe(false);
    expect(finish).toBe("function_call");
    expect(settled).toHaveLength(1);
  },
);

test.each([
  ["whole", false],
  ["streamed", true],
])(
  "symptom: custom tools are refused by a Chat upstream that only knows functions, %s",
  async (_name, stream) => {
    const { sent, messages, finish } = await askDeepseek(
      "patch",
      JSON.stringify({ input }),
      stream,
      {
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "custom", custom: { name: "patch" } }],
      },
    );
    expect(sent.tools).toMatchObject([{ type: "function", function: { name: "patch" } }]);
    const calls = messages.flatMap((message) => message.tool_calls ?? []);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ type: "custom", custom: { name: "patch", input } });
    expect(finish).toBe("tool_calls");
  },
);

test.each([
  ["messages", "/v1/messages"],
  ["chat", "/v1/chat/completions"],
] as const)(
  "symptom: DeepSeek's Anthropic endpoint refuses a %s tool turn without reasoning",
  async (operation, path) => {
    const { bodies, send } = serveGateway(() => claudeAnswer("lookup", {}), {
      preset: "deepseek_anthropic",
    });
    const messages =
      operation === "chat"
        ? [
            { role: "user", content: "hi" },
            {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "t1", type: "function", function: { name: "lookup", arguments: "{}" } },
              ],
            },
            { role: "tool", tool_call_id: "t1", content: "ok" },
          ]
        : [
            { role: "user", content: "hi" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "t1", name: "lookup", input: {} }],
            },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
          ];
    const parameters = { type: "object", properties: {} };
    const tools =
      operation === "chat"
        ? [{ type: "function", function: { name: "lookup", parameters } }]
        : [{ name: "lookup", input_schema: parameters }];
    const response = await send(operation, path, { max_tokens: 50, messages, tools });
    expect(response.status, await response.text()).toBe(200);
    expect(bodies[0]!.messages[1].content).toMatchObject([
      { type: "thinking", thinking: "" },
      { type: "tool_use", id: "t1" },
    ]);
  },
);

for (const operation of ["chat", "messages"] as const)
  test.each(
    Array.from({ length: 1 << ("lookup".length - 1) }, (_, cuts) => {
      const names = ["l"];
      for (const [i, ch] of [..."ookup"].entries()) {
        if (cuts & (1 << i)) names.push(ch);
        else names[names.length - 1] += ch;
      }
      return { names };
    }),
  )(
    `property: ${operation} charges trailing usage once after ID-less tool name fragments $names`,
    async ({ names }) => {
      const makeChoice = (delta: Json, finish_reason: string | null = null) => ({
        choices: [{ index: 0, delta, finish_reason }],
      });
      const tools = [...names.map((name) => ({ name })), { arguments: '{"q":"x"}' }];
      const frames = [
        ...tools.map((fn) =>
          makeChoice({ tool_calls: [{ index: 0, type: "function", function: fn }] }),
        ),
        makeChoice({}, "tool_calls"),
        { choices: [], usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 } },
      ];
      const { settled, send } = serveGateway(
        () =>
          new Response(
            frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") +
              "data: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          ),
        { preset: "openai" },
      );
      const response = await send(
        operation,
        operation === "chat" ? "/v1/chat/completions" : "/v1/messages",
        {
          messages: [{ role: "user", content: "hi" }],
          stream: true,
          max_tokens: 64,
        },
      );
      const text = await response.text();
      expect(response.status, text).toBe(200);
      expect(text).toContain(operation === "chat" ? "[DONE]" : "message_stop");
      const deltas = text
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)));
      const restored = deltas.map((body) =>
        operation === "chat"
          ? body.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name
          : body.content_block?.name,
      );
      expect(restored.join("")).toBe("lookup");
      const args = deltas.map((body) =>
        operation === "chat"
          ? body.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments
          : body.delta?.partial_json,
      );
      expect(args.join("")).toBe('{"q":"x"}');
      expect(settled).toMatchObject([
        {
          inputTokens: 5n,
          outputTokens: 9n,
          customerCostAtoms: 46_000n,
          supplierCostAtoms: 23_000n,
        },
      ]);
    },
  );
