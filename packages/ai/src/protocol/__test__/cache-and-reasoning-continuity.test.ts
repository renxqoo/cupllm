import { expect, test } from "bun:test";
import type { Protocol } from "../../values/vocabulary.ts";
import type { ConversionMode } from "../ir/request.ts";
import { decodeRequest, encodeRequest } from "../convert/request.ts";
import { decodeResponse, encodeResponse } from "../convert/response.ts";
import { SSEParser } from "../wire/sse.ts";
import { StreamTranslator } from "../convert/stream.ts";

type Json = Record<string, ReturnType<typeof JSON.parse>>;

const loss = expect.objectContaining({ status: 422, code: "conversion_loss" });
const cache = { type: "ephemeral" };

function convert(source: Protocol, target: Protocol, body: Json, mode: ConversionMode = "compat") {
  const droppedFields: string[] = [];
  const request = decodeRequest(body, source, { mode });
  const payload = encodeRequest(request, target, "m", { mode, droppedFields }) as Json;
  return { payload, droppedFields };
}

test("symptom: Chat cache markers are lost, so Claude bills the whole prompt every time", () => {
  const body = {
    messages: [
      { role: "system", content: [{ type: "text", text: "rules", cache_control: cache }] },
      {
        role: "user",
        content: [
          { type: "text", text: "doc", cache_control: { type: "ephemeral", ttl: "1h" } },
          { type: "text", text: "question" },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "t1", content: "out", cache_control: cache },
    ],
    tools: [
      {
        type: "function",
        function: { name: "f", parameters: { type: "object" } },
        cache_control: cache,
      },
    ],
  };
  const { payload, droppedFields } = convert("chat", "messages", body, "strict");
  expect(payload.system).toEqual([{ type: "text", text: "rules", cache_control: cache }]);
  expect(payload.messages[0].content).toEqual([
    { type: "text", text: "doc", cache_control: { type: "ephemeral", ttl: "1h" } },
    { type: "text", text: "question" },
  ]);
  expect(payload.messages[2].content).toEqual([
    { type: "tool_result", tool_use_id: "t1", content: "out", cache_control: cache },
  ]);
  expect(payload.tools[0].cache_control).toEqual(cache);
  expect(droppedFields).toEqual([]);
});

test("cache markers sent to a protocol without them are reported in compat and refused in strict", () => {
  const body = {
    messages: [{ role: "user", content: [{ type: "text", text: "a", cache_control: cache }] }],
  };
  for (const target of ["responses", "gemini"] as const) {
    const { payload, droppedFields } = convert("chat", target, body);
    expect(JSON.stringify(payload)).not.toContain("cache_control");
    expect(droppedFields).toEqual(["content.cache_control"]);
    expect(() => convert("chat", target, body, "strict")).toThrow(loss);
  }
});

test("a JSON instruction keeps the cached system prompt intact", () => {
  const { payload } = convert("chat", "messages", {
    messages: [
      { role: "system", content: [{ type: "text", text: "rules", cache_control: cache }] },
      { role: "user", content: "a" },
    ],
    response_format: { type: "json_object" },
  });
  expect(payload.system).toHaveLength(2);
  expect(payload.system[0]).toEqual({ type: "text", text: "rules", cache_control: cache });
  expect(payload.system[1].cache_control).toBeUndefined();
});

const signedTurn = [
  { type: "thinking", thinking: "plan", signature: "sig+/=1" },
  { type: "redacted_thinking", data: "opaque==" },
  { type: "tool_use", id: "t1", name: "f", input: {} },
];
const claudeReply = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude",
  content: signedTurn,
  stop_reason: "tool_use",
  usage: { input_tokens: 5, output_tokens: 7 },
};
const tools = {
  chat: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }],
  responses: [{ type: "function", name: "f", parameters: { type: "object" } }],
  gemini: [{ functionDeclarations: [{ name: "f", parameters: { type: "object" } }] }],
};

function followUp(client: "chat" | "responses" | "gemini", reply: Json): Json {
  if (client === "chat")
    return {
      tools: tools.chat,
      messages: [
        { role: "user", content: "a" },
        reply.choices[0].message,
        { role: "tool", tool_call_id: "t1", content: "out" },
      ],
    };
  if (client === "responses")
    return {
      tools: tools.responses,
      input: [
        { role: "user", content: "a" },
        ...reply.output,
        { type: "function_call_output", call_id: "t1", output: "out" },
      ],
    };
  return {
    tools: tools.gemini,
    contents: [
      { role: "user", parts: [{ text: "a" }] },
      reply.candidates[0].content,
      {
        role: "user",
        parts: [{ functionResponse: { id: "t1", name: "f", response: { result: "out" } } }],
      },
    ],
  };
}

for (const client of ["chat", "responses", "gemini"] as const)
  test(`symptom: Claude loses its signed thinking when a ${client} client returns a tool result`, () => {
    const reply = encodeResponse(
      decodeResponse(claudeReply, "messages", "anthropic"),
      client,
      "m",
    ) as Json;
    const { payload, droppedFields } = convert(
      client,
      "messages",
      JSON.parse(JSON.stringify(followUp(client, reply))),
    );
    expect(payload.messages[1]).toEqual({ role: "assistant", content: signedTurn });
    expect(droppedFields).toEqual([]);
  });

const claudeEvents = [
  { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "pl" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "an" } },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "signature_delta", signature: "sig+/=1" },
  },
  { type: "content_block_stop", index: 0 },
  {
    type: "content_block_start",
    index: 1,
    content_block: { type: "redacted_thinking", data: "opaque==" },
  },
  { type: "content_block_stop", index: 1 },
  {
    type: "content_block_start",
    index: 2,
    content_block: { type: "tool_use", id: "t1", name: "f", input: {} },
  },
  {
    type: "content_block_delta",
    index: 2,
    delta: { type: "input_json_delta", partial_json: "{}" },
  },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
  { type: "message_stop" },
];

function stream(target: Protocol, events: Json[]): Json[] {
  const translator = new StreamTranslator("messages", target, "anthropic", "m");
  const chunks = events.flatMap((event) => {
    const data = JSON.stringify(event);
    return translator.consume({ event: event.type, id: "", data, wire: "" }).chunks;
  });
  chunks.push(...translator.finalize());
  return new SSEParser()
    .feed(Buffer.concat(chunks), true)
    .filter((event) => event.data !== "[DONE]")
    .map((event) => JSON.parse(event.data));
}

function assemble(client: "chat" | "responses" | "gemini", events: Json[]): Json {
  if (client === "responses")
    return events.find((event) => event.type === "response.completed")!.response;
  if (client === "gemini")
    return {
      candidates: [
        {
          content: {
            role: "model",
            parts: events.flatMap((event) => event.candidates?.[0]?.content?.parts ?? []),
          },
        },
      ],
    };
  const deltas = events.flatMap((event) => event.choices.map((choice: Json) => choice.delta));
  const calls = deltas.flatMap((delta) => delta.tool_calls ?? []);
  return {
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          reasoning_content: deltas.map((delta) => delta.reasoning_content ?? "").join(""),
          thinking_blocks: deltas.flatMap((delta) => delta.thinking_blocks ?? []),
          tool_calls: [
            {
              id: calls[0].id,
              type: "function",
              function: {
                name: calls[0].function.name,
                arguments: calls.map((call) => call.function.arguments ?? "").join(""),
              },
            },
          ],
        },
      },
    ],
  };
}

for (const client of ["chat", "responses", "gemini"] as const)
  test(`symptom: Claude loses its signed thinking after a streamed ${client} tool turn`, () => {
    const reply = assemble(client, stream(client, claudeEvents));
    const { payload, droppedFields } = convert(client, "messages", followUp(client, reply));
    expect(payload.messages[1]).toEqual({ role: "assistant", content: signedTurn });
    expect(droppedFields).toEqual([]);
  });

test("a tampered or foreign reasoning token is dropped instead of being sent to Claude", () => {
  for (const encrypted_content of ["gAAAA-foreign", "gwrs1_", "gwrs1_%%%", "gwrs1_e30"]) {
    const { payload, droppedFields } = convert("responses", "messages", {
      input: [
        { role: "user", content: "a" },
        { type: "reasoning", summary: [], encrypted_content },
        { role: "assistant", content: "b" },
        { role: "user", content: "c" },
      ],
    });
    expect(payload.messages[1].content, encrypted_content).toEqual([{ type: "text", text: "b" }]);
    expect(droppedFields, encrypted_content).toEqual(["input.encrypted_content"]);
  }
});

test("signed thinking is never forwarded to a provider that did not sign it", () => {
  const { payload } = convert("messages", "responses", {
    max_tokens: 9,
    messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: signedTurn },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "out" }] },
    ],
  });
  const sent = JSON.stringify(payload);
  expect(sent).not.toContain("sig+/=1");
  expect(sent).not.toContain("opaque==");
});

test("symptom: thinking edited after signing makes every later Claude request fail", () => {
  for (const client of ["responses", "gemini"] as const) {
    const reply = encodeResponse(
      decodeResponse(claudeReply, "messages", "anthropic"),
      client,
      "m",
    ) as Json;
    const history = JSON.parse(
      JSON.stringify(followUp(client, reply)).replace('"plan"', '"[redacted]"'),
    );
    const { payload, droppedFields } = convert(client, "messages", history);
    expect(payload.messages[1], client).toEqual({
      role: "assistant",
      content: [signedTurn[2]],
    });
    expect(droppedFields, client).toContain("reasoning_history.signature");
  }
});
