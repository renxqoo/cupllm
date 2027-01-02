import { expect, test } from "bun:test";
import type { ReasoningProfile } from "../../provider/config.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import type { ConversionMode, EncodeRequestOptions } from "../ir/request.ts";
import { decodeRequest, encodeRequest } from "../convert/request.ts";
import { StreamTranslator } from "../convert/stream.ts";
import { SSEParser } from "../wire/sse.ts";
import { signedGeminiCallId } from "../gemini/call-id.ts";

type Json = Record<string, ReturnType<typeof JSON.parse>>;

const loss = expect.objectContaining({ status: 422, code: "conversion_loss" });
const hi = { role: "user", content: "hi" };
const parameters = { type: "object", properties: { a: { type: "string" } } };

function convert(
  source: Protocol,
  target: Protocol,
  body: Json,
  mode: ConversionMode = "compat",
  options: EncodeRequestOptions = {},
) {
  const droppedFields: string[] = [];
  const names = new Map<string, string>();
  const payload = encodeRequest(decodeRequest(body, source, { mode }), target, "m", {
    ...options,
    mode,
    droppedFields,
    onToolNames: (aliases) => {
      for (const [alias, name] of aliases) names.set(alias, name);
    },
  }) as Json;
  return { payload, droppedFields, names };
}

function fn(name: string, schema: Json | undefined = parameters): Json {
  return { type: "function", function: { name, ...(schema ? { parameters: schema } : {}) } };
}

function call(id: string, name = "f"): Json {
  return { id, type: "function", function: { name, arguments: "{}" } };
}

test("symptom: Claude rejects empty text that Chat accepts", () => {
  const { payload, droppedFields } = convert("chat", "messages", {
    messages: [
      hi,
      { role: "assistant", content: "", tool_calls: [call("c1")] },
      { role: "tool", tool_call_id: "c1", content: "" },
      { role: "assistant", content: "" },
      {
        role: "user",
        content: [
          { type: "text", text: " \n" },
          { type: "text", text: "q" },
        ],
      },
      { role: "assistant", content: "Answer: " },
    ],
    tools: [fn("f")],
  });
  expect(payload.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "f", input: {} }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "c1", content: "" },
        { type: "text", text: "q" },
      ],
    },
    { role: "assistant", content: [{ type: "text", text: "Answer:" }] },
  ]);
  expect(droppedFields).toEqual([]);
});

test("symptom: a system-only Chat request reaches Claude and Gemini without any message", () => {
  const body = { messages: [{ role: "system", content: "Say hi" }] };
  const claude = convert("chat", "messages", body);
  expect(claude.payload.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "Say hi" }] },
  ]);
  expect(claude.payload.system).toBeUndefined();
  expect(claude.droppedFields).toEqual(["message.system_position"]);
  const gemini = convert("chat", "gemini", body);
  expect(gemini.payload.contents).toEqual([{ role: "user", parts: [{ text: "Say hi" }] }]);
  expect(gemini.payload.systemInstruction).toBeUndefined();
  expect(() => convert("chat", "messages", body, "strict")).toThrow(loss);
});

test("symptom: long MCP tool names from Claude Code are rejected by OpenAI", () => {
  const long = `mcp__plugin_${"x".repeat(70)}`;
  const body = {
    max_tokens: 10,
    messages: [
      hi,
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: `${long}1`, input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ],
    tools: [`${long}1`, `${long}2`, "short"].map((name) => ({ name, input_schema: parameters })),
    tool_choice: { type: "tool", name: `${long}1` },
  };
  const { payload, names, droppedFields } = convert("messages", "chat", body, "strict");
  const sent: string[] = payload.tools.map((tool: Json) => tool.function.name);
  for (const name of sent) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  expect(new Set(sent).size).toBe(3);
  expect(sent.map((name) => names.get(name) ?? name)).toEqual([`${long}1`, `${long}2`, "short"]);
  expect(payload.messages[1].tool_calls[0].function.name).toBe(sent[0]);
  expect(payload.tool_choice.function.name).toBe(sent[0]!);
  expect(droppedFields).toEqual([]);
  expect(convert("messages", "chat", body).payload).toEqual(
    convert("messages", "chat", body).payload,
  );
});

test("tool aliases never collide with a name the client already uses", () => {
  const first = convert("chat", "messages", { messages: [hi], tools: [fn("a.b")] });
  const alias: string = first.payload.tools[0].name;
  expect(alias).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
  const second = convert("chat", "messages", { messages: [hi], tools: [fn("a.b"), fn(alias)] });
  const sent: string[] = second.payload.tools.map((tool: Json) => tool.name);
  expect(new Set(sent).size).toBe(2);
  expect(sent.map((name) => second.names.get(name) ?? name)).toEqual(["a.b", alias]);
});

test("symptom: tool names that start with a digit are rejected by Gemini", () => {
  const { payload, names } = convert("chat", "gemini", { messages: [hi], tools: [fn("3d_view")] });
  const sent = payload.tools[0].functionDeclarations[0].name;
  expect(sent).toMatch(/^[a-zA-Z_][a-zA-Z0-9_-]*$/);
  expect(names.get(sent)).toBe("3d_view");
});

test("symptom: tool call IDs issued by one provider are rejected by another", () => {
  const history = (id: string) => ({
    messages: [
      hi,
      { role: "assistant", content: null, tool_calls: [call(id), call("c2")] },
      { role: "tool", tool_call_id: id, content: "r" },
      { role: "tool", tool_call_id: "c2", content: "r" },
    ],
    tools: [fn("f")],
  });
  const claude = convert("chat", "messages", history("call:1.2|x"), "strict").payload.messages;
  const [used, plain] = claude[1].content;
  expect(used.id).toMatch(/^[a-zA-Z0-9_-]+$/);
  expect(claude[2].content.map((part: Json) => part.tool_use_id)).toEqual([used.id, "c2"]);
  expect(plain.id).toBe("c2");
  const signed = signedGeminiCallId("g1", "s".repeat(400))!;
  const input = convert("chat", "responses", history(signed), "strict").payload.input;
  expect(input[1].call_id.length).toBeLessThanOrEqual(64);
  expect(input[3].call_id).toBe(input[1].call_id);
  const chat = convert(
    "messages",
    "chat",
    {
      max_tokens: 10,
      messages: [
        hi,
        { role: "assistant", content: [{ type: "tool_use", id: signed, name: "f", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: signed, content: "r" }] },
      ],
    },
    "strict",
  ).payload.messages;
  expect(chat[1].tool_calls[0].id.length).toBeLessThanOrEqual(40);
  expect(chat[2].tool_call_id).toBe(chat[1].tool_calls[0].id);
});

test("symptom: a function without parameters is rejected for its empty schema", () => {
  const body = { messages: [hi], tools: [{ type: "function", function: { name: "now" } }] };
  const schema = { type: "object", properties: {} };
  expect(convert("chat", "messages", body).payload.tools[0].input_schema).toEqual(schema);
  expect(convert("chat", "responses", body).payload.tools[0].parameters).toEqual(schema);
  expect(
    convert("chat", "gemini", body).payload.tools[0].functionDeclarations[0].parametersJsonSchema,
  ).toEqual(schema);
});

test("symptom: Claude rejects tool history when the follow-up request omits tools", () => {
  const { payload } = convert("chat", "messages", {
    messages: [
      hi,
      { role: "assistant", content: null, tool_calls: [call("c1", "lookup")] },
      { role: "tool", tool_call_id: "c1", content: "r" },
    ],
  });
  expect(payload.tools).toMatchObject([{ name: "lookup", input_schema: { type: "object" } }]);
  expect(payload.tool_choice).toEqual({ type: "none" });
});

test("symptom: an empty tools list keeps a tool_choice that upstreams reject", () => {
  const body = { messages: [hi], tools: [], tool_choice: "auto", parallel_tool_calls: true };
  expect(convert("chat", "messages", body).payload.tool_choice).toBeUndefined();
  expect(convert("chat", "gemini", body).payload.toolConfig).toBeUndefined();
  expect(convert("chat", "responses", body).payload.tool_choice).toBeUndefined();
  const chat = convert("responses", "chat", { input: "x", tools: [], tool_choice: "auto" });
  expect(chat.payload.tool_choice).toBeUndefined();
});

test("symptom: Chat sampling values outside Claude's limits fail upstream", () => {
  const hot = convert("chat", "messages", { messages: [hi], temperature: 1.7 });
  expect(hot.payload.temperature).toBe(1);
  expect(hot.droppedFields).toEqual(["temperature"]);
  const both = convert("chat", "messages", { messages: [hi], temperature: 0.3, top_p: 0.8 });
  expect(both.payload.temperature).toBe(0.3);
  expect(both.payload.top_p).toBeUndefined();
  expect(both.droppedFields).toEqual(["top_p"]);
  const neutral = convert(
    "chat",
    "messages",
    { messages: [hi], temperature: 0.3, top_p: 1 },
    "strict",
  );
  expect(neutral.payload).toMatchObject({ temperature: 0.3 });
  expect(neutral.payload.top_p).toBeUndefined();
  expect(neutral.droppedFields).toEqual([]);
  expect(() => convert("chat", "messages", { messages: [hi], temperature: 1.7 }, "strict")).toThrow(
    loss,
  );
});

test("symptom: stop sequences beyond the target's rules fail upstream", () => {
  const claude = convert("chat", "messages", { messages: [hi], stop: ["\n", "END"] });
  expect(claude.payload.stop_sequences).toEqual(["END"]);
  expect(claude.droppedFields).toEqual(["stop"]);
  const only = convert("chat", "messages", { messages: [hi], stop: "\n\n" });
  expect(only.payload.stop_sequences).toBeUndefined();
  const many = { max_tokens: 9, messages: [hi], stop_sequences: ["1", "2", "3", "4", "5", "6"] };
  const gemini = convert("messages", "gemini", many);
  expect(gemini.payload.generationConfig.stopSequences).toEqual(["1", "2", "3", "4", "5"]);
  expect(gemini.droppedFields).toEqual(["stop"]);
  expect(convert("messages", "chat", many).payload.stop).toEqual(["1", "2", "3", "4"]);
});

test("Chat seed and top_k reach the targets that accept them", () => {
  const body = { messages: [hi], seed: 7, top_k: 20 };
  const gemini = convert("chat", "gemini", body);
  expect(gemini.payload.generationConfig).toMatchObject({ seed: 7, topK: 20 });
  expect(gemini.droppedFields).toEqual([]);
  const claude = convert("chat", "messages", body);
  expect(claude.payload.top_k).toBe(20);
  expect(claude.droppedFields).toEqual(["seed"]);
});

const budget: ReasoningProfile = {
  kind: "budget",
  minimum: 1024,
  can_disable: true,
  budgets: { low: 1024, medium: 2048, high: 4096 },
};
const levels = (...values: string[]): ReasoningProfile => ({ kind: "level", values });

test("symptom: an effort level the target lacks fails instead of using the nearest one", () => {
  const cases: [Protocol, ReasoningProfile | undefined, string, Json][] = [
    ["gemini", levels("low", "high"), "medium", { thinkingLevel: "LOW" }],
    ["gemini", levels("low", "high"), "xhigh", { thinkingLevel: "HIGH" }],
    ["gemini", levels("low", "high"), "minimal", { thinkingLevel: "LOW" }],
    ["gemini", budget, "max", { thinkingBudget: 4096 }],
  ];
  for (const [target, reasoningProfile, reasoning_effort, thinkingConfig] of cases) {
    const body = { messages: [hi], reasoning_effort };
    const result = convert("chat", target, body, "compat", { reasoningProfile: reasoningProfile! });
    expect(result.payload.generationConfig.thinkingConfig, reasoning_effort).toEqual(
      thinkingConfig,
    );
    expect(result.droppedFields).toEqual(["reasoning_effort"]);
    expect(() =>
      convert("chat", target, body, "strict", { reasoningProfile: reasoningProfile! }),
    ).toThrow(loss);
  }
  const claude = convert("chat", "messages", { messages: [hi], reasoning_effort: "minimal" });
  expect(claude.payload.output_config).toEqual({ effort: "low" });
  expect(claude.droppedFields).toEqual(["reasoning_effort"]);
});

test("symptom: an effort hint fails models that have no reasoning control", () => {
  const body = { messages: [hi], reasoning_effort: "high" };
  const unknown = convert("chat", "gemini", body);
  expect(unknown.payload.generationConfig.thinkingConfig).toBeUndefined();
  expect(unknown.droppedFields).toEqual(["reasoning_effort"]);
  const none = convert(
    "messages",
    "chat",
    {
      max_tokens: 9,
      messages: [hi],
      output_config: { effort: "high" },
    },
    "compat",
    { reasoningProfile: { kind: "unsupported" } },
  );
  expect(none.payload.reasoning_effort).toBeUndefined();
  expect(none.droppedFields).toEqual(["output_config.effort"]);
});

test("turning reasoning off stays refused when the target cannot turn it off", () => {
  expect(() =>
    convert("chat", "gemini", { messages: [hi], reasoning_effort: "none" }, "compat", {
      reasoningProfile: levels("low", "high"),
    }),
  ).toThrow(loss);
});

test("symptom: a Gemini thinking budget is lost on other protocols", () => {
  const body = (thinkingBudget: number) => ({
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    generationConfig: { thinkingConfig: { thinkingBudget } },
  });
  expect(convert("gemini", "chat", body(1000)).payload.reasoning_effort).toBe("low");
  expect(convert("gemini", "chat", body(8000)).payload.reasoning_effort).toBe("medium");
  expect(convert("gemini", "messages", body(20000)).payload.output_config).toEqual({
    effort: "high",
  });
  expect(convert("gemini", "chat", body(-1)).payload.reasoning_effort).toBeUndefined();
});

test("symptom: a Chat thinking object fails every other protocol", () => {
  const on = { messages: [hi], thinking: { type: "enabled", budget_tokens: 4000 } };
  expect(convert("chat", "messages", on).payload.output_config).toEqual({ effort: "medium" });
  const off = { messages: [hi], thinking: { type: "disabled" } };
  expect(convert("chat", "messages", off).payload.thinking).toEqual({ type: "disabled" });
  expect(() => convert("chat", "messages", on, "strict")).toThrow(loss);
});

test("symptom: budget thinking breaks forced tools, unsigned tool loops and sampling on Claude", () => {
  const run = (extra: Json) =>
    convert(
      "chat",
      "messages",
      { messages: [hi], tools: [fn("f")], reasoning_effort: "high", ...extra },
      "compat",
      { reasoningProfile: budget },
    );
  expect(run({}).payload.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
  const forced = run({ tool_choice: "required" });
  expect(forced.payload.thinking).toBeUndefined();
  expect(forced.payload.tool_choice).toEqual({ type: "any" });
  expect(forced.droppedFields).toEqual(["reasoning_effort"]);
  const loop = run({
    messages: [
      hi,
      { role: "assistant", content: null, tool_calls: [call("c1")] },
      { role: "tool", tool_call_id: "c1", content: "r" },
    ],
  });
  expect(loop.payload.thinking).toBeUndefined();
  expect(loop.droppedFields).toEqual(["reasoning_effort"]);
  const signed = run({
    messages: [
      hi,
      {
        role: "assistant",
        content: null,
        thinking_blocks: [{ type: "thinking", thinking: "t", signature: "s" }],
        tool_calls: [call("c1")],
      },
      { role: "tool", tool_call_id: "c1", content: "r" },
    ],
  });
  expect(signed.payload.thinking.type).toBe("enabled");
  const sampled = run({ temperature: 0.2, top_k: 4 });
  expect(sampled.payload.thinking.type).toBe("enabled");
  expect(sampled.payload.temperature).toBeUndefined();
  expect(sampled.payload.top_k).toBeUndefined();
  expect(sampled.droppedFields).toEqual(["temperature", "top_k"]);
});

test("symptom: Gemini rejects tool history from other models for missing thought signatures", () => {
  const turn = (id: string): Json[] => [
    { role: "assistant", content: null, tool_calls: [call(`${id}a`), call(`${id}b`)] },
    { role: "tool", tool_call_id: `${id}a`, content: "r" },
    { role: "tool", tool_call_id: `${id}b`, content: "r" },
  ];
  const body = { messages: [hi, ...turn("x"), hi, ...turn("y")], tools: [fn("f")] };
  const signatures = (profile: ReasoningProfile) =>
    convert("chat", "gemini", body, "compat", { reasoningProfile: profile })
      .payload.contents.filter((content: Json) => content.role === "model")
      .map((content: Json) => content.parts.map((part: Json) => part.thoughtSignature));
  expect(signatures(levels("low", "high"))).toEqual([
    [undefined, undefined],
    ["skip_thought_signature_validator", undefined],
  ]);
  expect(signatures(budget)).toEqual([
    [undefined, undefined],
    [undefined, undefined],
  ]);
});

test("symptom: Claude rejects structured output schemas that OpenAI and Gemini accept", () => {
  const schema = {
    type: "object",
    properties: {
      age: { type: "integer", minimum: 1, maximum: 120, description: "Years" },
      tags: { type: "array", items: { type: "string", pattern: "^a" }, minItems: 2 },
      pet: { oneOf: [{ $ref: "#/$defs/cat" }, { type: "null" }] },
      note: { type: "string", nullable: true },
      minimum: { type: "string" },
    },
    required: ["age"],
    $defs: { cat: { type: "object", properties: { lives: { type: "number", multipleOf: 1 } } } },
  };
  const body = {
    messages: [hi],
    response_format: { type: "json_schema", json_schema: { name: "r", schema } },
  };
  const before = structuredClone(schema);
  const { payload, droppedFields } = convert("chat", "messages", body);
  expect(payload.output_config.format.schema).toEqual({
    type: "object",
    properties: {
      age: { type: "integer", description: "Years (minimum: 1, maximum: 120)" },
      tags: {
        type: "array",
        items: { type: "string", pattern: "^a" },
        description: "(minItems: 2)",
      },
      pet: { anyOf: [{ $ref: "#/$defs/cat" }, { type: "null" }] },
      note: { type: ["string", "null"] },
      minimum: { type: "string" },
    },
    required: ["age"],
    additionalProperties: false,
    $defs: {
      cat: {
        type: "object",
        properties: { lives: { type: "number", description: "(multipleOf: 1)" } },
        additionalProperties: false,
      },
    },
  });
  expect(droppedFields).toEqual(["response_format.schema_constraints"]);
  expect(schema).toEqual(before);
  expect(() => convert("chat", "messages", body, "strict")).toThrow(loss);
  const plain = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
  const ok = convert(
    "chat",
    "messages",
    { messages: [hi], response_format: { type: "json_schema", json_schema: { schema: plain } } },
    "strict",
  );
  expect(ok.payload.output_config.format.schema).toEqual({ ...plain, additionalProperties: false });
});

test("symptom: an allowed_tools choice fails every converted request", () => {
  const chat = {
    messages: [hi],
    tools: [fn("f"), fn("g"), fn("h")],
    tool_choice: {
      type: "allowed_tools",
      allowed_tools: { mode: "required", tools: [fn("f"), fn("h")] },
    },
  };
  const claude = convert("chat", "messages", chat, "strict").payload;
  expect(claude.tools.map((tool: Json) => tool.name)).toEqual(["f", "h"]);
  expect(claude.tool_choice).toEqual({ type: "any" });
  const responses = {
    input: "x",
    tools: ["f", "g"].map((name) => ({ type: "function", name, parameters })),
    tool_choice: { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "g" }] },
  };
  const gemini = convert("responses", "gemini", responses).payload;
  expect(gemini.tools[0].functionDeclarations.map((tool: Json) => tool.name)).toEqual(["g"]);
  expect(gemini.toolConfig.functionCallingConfig.mode).toBe("AUTO");
  chat.tool_choice.allowed_tools.tools = [fn("missing")];
  expect(() => convert("chat", "messages", chat)).toThrow(loss);
});

test("symptom: an earlier refusal blocks the conversation from moving to Claude or Gemini", () => {
  const body = { messages: [hi, { role: "assistant", content: null, refusal: "No." }, hi] };
  const claude = convert("chat", "messages", body);
  expect(claude.payload.messages[1]).toEqual({
    role: "assistant",
    content: [{ type: "text", text: "No." }],
  });
  expect(claude.droppedFields).toEqual(["message.refusal"]);
  expect(convert("chat", "gemini", body).payload.contents[1].parts).toEqual([{ text: "No." }]);
  expect(() => convert("chat", "messages", body, "strict")).toThrow(loss);
});

test.each(["lookup", "plugin.lookup", "x".repeat(78)])(
  "property: Responses snapshots of %s retain the original tool name even when the final one differs",
  (name) => {
    const { payload, names } = convert("messages", "responses", {
      messages: [hi],
      max_tokens: 32,
      tools: [{ name, input_schema: parameters }],
    });
    const sent: string = payload.tools[0].name;
    const call = { type: "function_call", name: sent, call_id: "c1", arguments: "{}" };
    function replay(done: boolean, finalName: string) {
      const stream = new StreamTranslator("responses", "messages", "openai", "m", {
        toolNames: names,
      });
      const frames = [
        { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 0, delta: "{}" },
        ...(done ? [{ type: "response.output_item.done", output_index: 0, item: call }] : []),
        { type: "response.completed", response: { output: [{ ...call, name: finalName }] } },
      ];
      const chunks = frames.flatMap(
        (frame) =>
          stream.consume({
            event: frame.type,
            id: "",
            wire: "",
            data: JSON.stringify(frame),
          }).chunks,
      );
      return new SSEParser()
        .feed(Buffer.concat([...chunks, ...stream.finalize()]), true)
        .map(({ data }) => JSON.parse(data).content_block)
        .filter((block) => block?.type === "tool_use");
    }
    for (const done of [true, false]) {
      expect(replay(done, sent)).toMatchObject([{ id: "c1", name }]);
      expect(replay(done, "changed")).toMatchObject([{ id: "c1", name }]);
    }
  },
);

test.each(["plugin.lookup", "x".repeat(78)])(
  "property: every Chat name split restores %s before eager or deferred delivery",
  (name) => {
    const { payload, names } = convert("messages", "chat", {
      messages: [hi],
      max_tokens: 32,
      tools: [{ name, input_schema: parameters }],
    });
    const sent: string = payload.tools[0].function.name;
    expect(sent).not.toBe(name);
    for (let cut = 0; cut <= sent.length; cut++) {
      for (const eager of [true, false]) {
        const stream = new StreamTranslator("chat", "messages", "openai", "m", {
          toolNames: names,
          eagerInputTools: eager ? new Set([name]) : undefined,
        });
        const send = (fragment: string, args: string) => {
          const delta = {
            tool_calls: [{ id: "c", index: 0, function: { name: fragment, arguments: args } }],
          };
          const data = JSON.stringify({ choices: [{ index: 0, delta }] });
          return stream.consume({ event: "", id: "", wire: "", data }).chunks;
        };
        const chunks = [...send(sent.slice(0, cut), ""), ...send(sent.slice(cut), "{}")];
        const read = () =>
          new SSEParser()
            .feed(Buffer.concat(chunks), true)
            .map(({ data }) => JSON.parse(data).content_block)
            .filter((block) => block?.type === "tool_use");
        const label = `cut=${cut}, eager=${eager}`;
        if (eager) expect(read(), label).toMatchObject([{ name, id: "c" }]);
        stream.consume({ event: "", id: "", wire: "", data: "[DONE]" });
        chunks.push(...stream.finalize());
        expect(read(), label).toMatchObject([{ name, id: "c" }]);
        expect(stream.targetOutput.asciiChars, label).toBe(name.length + 2);
      }
    }
  },
);

test("property: splitting an alias cannot bypass the retained byte limit of the restored name", () => {
  const name = "x".repeat(78);
  const { payload, names } = convert("messages", "chat", {
    messages: [hi],
    max_tokens: 32,
    tools: [{ name, input_schema: parameters }],
  });
  const alias: string = payload.tools[0].function.name;
  for (const cut of [1, alias.length - 1, alias.length]) {
    for (const spare of [-1, 0]) {
      const stream = new StreamTranslator("chat", "responses", "openai", "m", {
        toolNames: names,
        maxAggregate: Buffer.byteLength(name) + spare,
      });
      const feed = () => {
        for (const part of [alias.slice(0, cut), alias.slice(cut)]) {
          const delta = { tool_calls: [{ index: 0, function: { name: part } }] };
          stream.consume({
            event: "",
            wire: "",
            id: "",
            data: JSON.stringify({ choices: [{ index: 0, delta }] }),
          });
        }
      };
      const label = `cut=${cut} spare=${spare}`;
      if (spare < 0)
        expect(feed, label).toThrow(expect.objectContaining({ code: "conversion_limit" }));
      else {
        feed();
        stream.consume({ event: "", id: "", wire: "", data: "[DONE]" });
        expect(Buffer.concat(stream.finalize()).toString(), label).toContain(name);
      }
    }
  }
});
