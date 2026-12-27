import { describe, expect, test } from "bun:test";
import { decodeRequest, encodeRequest } from "../convert/request.ts";
import { decodeResponse, encodeResponse } from "../convert/response.ts";
import { StreamTranslator } from "../convert/stream.ts";

type Json = ReturnType<typeof JSON.parse>;
type Protocol = "chat" | "responses" | "messages" | "gemini";

const dialects = {
  chat: "openai",
  responses: "openai",
  messages: "anthropic",
  gemini: "gemini",
} as const;

function translate(
  source: Protocol,
  target: Protocol,
  frames: Json[],
  options: ConstructorParameters<typeof StreamTranslator>[4] = {},
): Json[] {
  const translator = new StreamTranslator(source, target, dialects[source], "m", options);
  const chunks = [
    ...frames.flatMap((frame) => {
      const data = typeof frame === "string" ? frame : JSON.stringify(frame);
      return translator.consume({ event: "message", id: "", wire: "", data }).chunks;
    }),
    ...translator.finalize(),
  ];
  return new TextDecoder()
    .decode(Buffer.concat(chunks))
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)));
}

const chatChunk = (delta: Json, finish_reason: string | null = null) => ({
  choices: [{ index: 0, delta, finish_reason }],
});
const chatEnd = [
  { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  "[DONE]",
];
const responsesEnd = (output: Json[], status = "completed", reason?: string) => ({
  type: `response.${status}`,
  response: {
    id: "r",
    status,
    output,
    ...(reason ? { incomplete_details: { reason } } : {}),
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  },
});

const messagesText = (events: Json[]) => events.map((event) => event.delta?.text ?? "").join("");
const messagesStop = (events: Json[]) =>
  events.find((event) => event.type === "message_delta").delta.stop_reason;
const geminiParts = (events: Json[]) =>
  events.flatMap((event) => event.candidates[0].content.parts);

describe("symptom: a model refusal becomes a 502 for Messages and Gemini clients", () => {
  const refusals: [Protocol, Json, Json[]][] = [
    [
      "chat",
      {
        id: "c",
        choices: [{ message: { role: "assistant", refusal: "I can't." }, finish_reason: "stop" }],
      },
      [chatChunk({ refusal: "I can" }), chatChunk({ refusal: "'t." }, "stop"), ...chatEnd],
    ],
    [
      "responses",
      {
        id: "r",
        status: "completed",
        output: [{ type: "message", content: [{ type: "refusal", refusal: "I can't." }] }],
      },
      [
        { type: "response.refusal.delta", output_index: 0, content_index: 0, delta: "I can" },
        { type: "response.refusal.delta", output_index: 0, content_index: 0, delta: "'t." },
        responsesEnd([{ type: "message", content: [{ type: "refusal", refusal: "I can't." }] }]),
      ],
    ],
  ];

  test.each(refusals)("%s unary", (source, body) => {
    const completion = decodeResponse(body, source, dialects[source]);
    expect(encodeResponse(completion, "messages", "m")).toMatchObject({
      content: [{ type: "text", text: "I can't." }],
      stop_reason: "refusal",
    });
    expect(encodeResponse(completion, "gemini", "m")).toMatchObject({
      candidates: [{ content: { parts: [{ text: "I can't." }] }, finishReason: "SAFETY" }],
    });
  });

  test.each(refusals)("%s stream", (source, _body, frames) => {
    const messages = translate(source, "messages", frames);
    expect(messagesText(messages)).toBe("I can't.");
    expect(messagesStop(messages)).toBe("refusal");
    const gemini = translate(source, "gemini", frames);
    expect(geminiParts(gemini)).toEqual([{ text: "I can" }, { text: "'t." }]);
    expect(gemini.at(-1).candidates[0].finishReason).toBe("SAFETY");
  });
});

describe("symptom: a legacy Chat function_call answer becomes a 502 for other protocols", () => {
  test("unary", () => {
    const completion = decodeResponse(
      {
        id: "c",
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              function_call: { name: "lookup", arguments: '{"q":"a"}' },
            },
            finish_reason: "function_call",
          },
        ],
      },
      "chat",
      "openai",
    );
    expect(encodeResponse(completion, "messages", "m")).toMatchObject({
      content: [
        {
          type: "tool_use",
          id: expect.stringMatching(/^call_/),
          name: "lookup",
          input: { q: "a" },
        },
      ],
      stop_reason: "tool_use",
    });
  });

  test("stream", () => {
    const events = translate("chat", "messages", [
      chatChunk({ function_call: { name: "lookup", arguments: '{"q"' } }),
      chatChunk({ function_call: { arguments: ':"a"}' } }),
      chatChunk({}, "function_call"),
      ...chatEnd,
    ]);
    const start = events.find((event) => event.type === "content_block_start");
    expect(start.content_block).toMatchObject({
      type: "tool_use",
      id: expect.stringMatching(/^call_/),
      name: "lookup",
    });
    expect(events.map((event) => event.delta?.partial_json ?? "").join("")).toBe('{"q":"a"}');
    expect(messagesStop(events)).toBe("tool_use");
  });
});

test.each([
  [
    "chat",
    { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "vendor_end" }] },
  ],
  ["messages", { content: [{ type: "text", text: "ok" }], stop_reason: "vendor_end" }],
  [
    "gemini",
    { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "VENDOR_END" }] },
  ],
] as const)(
  "symptom: a finished %s answer is discarded because its finish reason is new",
  (source, body) => {
    const target = source === "chat" ? "messages" : "chat";
    const encoded: Json = encodeResponse(
      decodeResponse(body, source, dialects[source]),
      target,
      "m",
    );
    expect(encoded.choices?.[0].message.content ?? encoded.content[0].text).toBe("ok");
    expect(encoded.choices?.[0].finish_reason ?? encoded.stop_reason).toBe(
      target === "chat" ? "stop" : "end_turn",
    );
  },
);

test.each([
  ["chat", "network_error"],
  ["gemini", "MALFORMED_FUNCTION_CALL"],
] as const)(
  "a %s answer that ended with %s keeps its text and fails only without any",
  (source, reason) => {
    const decode = (text: string) =>
      decodeResponse(
        source === "chat"
          ? { choices: [{ message: { role: "assistant", content: text }, finish_reason: reason }] }
          : { candidates: [{ content: { parts: [{ text }] }, finishReason: reason }] },
        source,
        dialects[source],
      );
    expect(decode("par")).toMatchObject({
      parts: [{ type: "text", text: "par" }],
      finish: "length",
    });
    expect(() => decode("")).toThrow(
      expect.objectContaining({ status: 502, code: "provider_failed" }),
    );
  },
);

describe("symptom: an answer cut inside tool arguments becomes a 502 instead of a length stop", () => {
  const call = { id: "t", type: "function", function: { name: "write", arguments: '{"text":"lo' } };

  test("unary drops only the unusable call", () => {
    const completion = decodeResponse(
      {
        id: "c",
        choices: [
          {
            message: { role: "assistant", content: "Writing", tool_calls: [call] },
            finish_reason: "length",
          },
        ],
      },
      "chat",
      "openai",
    );
    expect(encodeResponse(completion, "messages", "m")).toMatchObject({
      content: [{ type: "text", text: "Writing" }],
      stop_reason: "max_tokens",
    });
    expect(encodeResponse(completion, "gemini", "m")).toMatchObject({
      candidates: [{ content: { parts: [{ text: "Writing" }] }, finishReason: "MAX_TOKENS" }],
    });
  });

  test("stream ends with the length stop", () => {
    const frames = [
      chatChunk({ content: "Writing" }),
      chatChunk({ tool_calls: [{ index: 0, ...call }] }, "length"),
      ...chatEnd,
    ];
    expect(messagesStop(translate("chat", "messages", frames))).toBe("max_tokens");
    const gemini = translate("chat", "gemini", frames);
    expect(geminiParts(gemini)).toEqual([{ text: "Writing" }]);
    expect(gemini.at(-1).candidates[0].finishReason).toBe("MAX_TOKENS");
  });

  test("the same broken arguments in a finished answer stay an upstream failure", () => {
    const completion = decodeResponse(
      { choices: [{ message: { tool_calls: [call] }, finish_reason: "tool_calls" }] },
      "chat",
      "openai",
    );
    expect(() => encodeResponse(completion, "messages", "m")).toThrow(
      expect.objectContaining({ status: 502 }),
    );
  });
});

describe("tool history an upstream would reject", () => {
  const history = (messages: Json[]) => ({ model: "m", max_tokens: 64, messages });
  const use = (id: string) => ({ type: "tool_use", id, name: "read", input: {} });
  const result = (id: string, content: string) => ({
    type: "tool_result",
    tool_use_id: id,
    content,
  });
  const convert = (body: Json, target: Protocol, source: Protocol = "messages") => {
    const droppedFields: string[] = [];
    const encoded: Json = encodeRequest(
      decodeRequest(body, source, { mode: "compat" }),
      target,
      "up",
      { mode: "compat", droppedFields },
    );
    return { encoded, droppedFields };
  };

  test("symptom: a final turn that answers only some parallel calls is sent with a call left open", () => {
    const { encoded, droppedFields } = convert(
      history([
        { role: "assistant", content: [use("a"), use("b")] },
        { role: "user", content: [result("a", "A")] },
      ]),
      "chat",
    );
    const replies = encoded.messages.filter((message: Json) => message.role === "tool");
    expect(replies.map((message: Json) => message.tool_call_id)).toEqual(["a", "b"]);
    expect(replies[0].content).toBe("A");
    expect(droppedFields).toEqual(["tool_calls.missing_result"]);
  });

  test("symptom: an interrupted tool call without a result makes the conversation unusable", () => {
    const body = history([
      { role: "assistant", content: [use("a"), use("b")] },
      { role: "user", content: [result("a", "A"), { type: "text", text: "continue" }] },
    ]);
    const { encoded, droppedFields } = convert(body, "chat");
    expect(encoded.messages.map((message: Json) => [message.role, message.tool_call_id])).toEqual([
      ["assistant", undefined],
      ["tool", "a"],
      ["tool", "b"],
      ["user", undefined],
    ]);
    expect(encoded.messages[1].content).toBe("A");
    expect(droppedFields).toEqual(["tool_calls.missing_result"]);
    expect(() => encodeRequest(decodeRequest(body, "messages"), "chat", "up")).toThrow(
      "tool_calls.result_order",
    );
  });

  test("symptom: a result written after other text is separated from its call", () => {
    const { encoded, droppedFields } = convert(
      history([
        { role: "assistant", content: [use("a")] },
        { role: "user", content: "wait" },
        { role: "user", content: [result("a", "A")] },
      ]),
      "responses",
    );
    expect(encoded.input.map((item: Json) => item.type)).toEqual([
      "function_call",
      "function_call_output",
      "message",
    ]);
    expect(droppedFields).toEqual(["tool_calls.result_order"]);
  });

  test("symptom: a result whose call was trimmed from the history is sent unmatched", () => {
    const { encoded, droppedFields } = convert(
      {
        messages: [
          { role: "tool", tool_call_id: "gone", content: "old" },
          { role: "user", content: "go" },
        ],
      },
      "messages",
      "chat",
    );
    expect(encoded.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "[Result of an earlier tool call]\nold" },
          { type: "text", text: "go" },
        ],
      },
    ]);
    expect(droppedFields).toEqual(["tool_result.without_call"]);
  });

  test("reused call IDs keep each result with its own call", () => {
    const { encoded, droppedFields } = convert(
      history([
        { role: "assistant", content: [use("a")] },
        { role: "user", content: "skipped" },
        { role: "assistant", content: [use("a")] },
        { role: "user", content: [result("a", "second")] },
      ]),
      "chat",
    );
    const replies = encoded.messages.filter((message: Json) => message.role === "tool");
    expect(replies).toHaveLength(2);
    expect(replies[0].content).not.toContain("second");
    expect(replies[1].content).toBe("second");
    expect(droppedFields).toEqual(["tool_calls.missing_result"]);
  });

  test("symptom: malformed arguments recorded in one old call fail the whole conversation", () => {
    const body = {
      messages: [
        {
          role: "assistant",
          tool_calls: [
            { id: "a", type: "function", function: { name: "read", arguments: '{"path":' } },
          ],
        },
        { role: "tool", tool_call_id: "a", content: "invalid JSON" },
      ],
    };
    const { encoded, droppedFields } = convert(body, "messages", "chat");
    expect(encoded.messages[0].content[0].input).toEqual({ raw_arguments: '{"path":' });
    expect(droppedFields).toEqual(["tool_calls.arguments"]);
    expect(() => encodeRequest(decodeRequest(body, "chat"), "messages", "up")).toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });
});

describe("harmless request options", () => {
  test("symptom: Claude thinking disabled together with an effort is rejected", () => {
    const body = {
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "disabled" },
      output_config: { effort: "high" },
    };
    const request = decodeRequest(body, "messages", { mode: "compat" });
    expect(request.reasoningEffort).toBe("none");
    expect(request.droppedFields).toEqual(["output_config.effort"]);
    expect(() => decodeRequest(body, "messages")).toThrow("thinking");
  });

  test("symptom: a Gemini seed is dropped although Chat accepts it", () => {
    const request = decodeRequest(
      {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: { seed: 7 },
      },
      "gemini",
      { mode: "compat" },
    );
    expect(encodeRequest(request, "chat", "up", { mode: "strict" }).seed).toBe(7);
  });

  test("symptom: a new stream_options key rejects the request", () => {
    const body = {
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      stream_options: { include_usage: true, include_obfuscation: false },
    };
    expect(decodeRequest(body, "chat", { mode: "compat" }).droppedFields).toEqual([
      "stream_options.include_obfuscation",
    ]);
    expect(() => decodeRequest(body, "chat")).toThrow("stream_options.include_obfuscation");
  });
});

describe("symptom: reasoning vanishes when the channel does not name its reasoning field", () => {
  test.each(["reasoning_content", "reasoning"])("Chat upstream sends %s", (field) => {
    const message = { role: "assistant", content: "hi", [field]: "plan" };
    const unary = decodeResponse(
      { id: "c", choices: [{ message, finish_reason: "stop" }] },
      "chat",
      "openai",
    );
    expect(unary.parts).toEqual([
      { type: "reasoning", text: "plan" },
      { type: "text", text: "hi" },
    ]);
    const events = translate("chat", "messages", [
      chatChunk({ [field]: "pl" }),
      chatChunk({ [field]: "an" }),
      chatChunk({ content: "hi" }, "stop"),
      ...chatEnd,
    ]);
    expect(events.map((event) => event.delta?.thinking ?? "").join("")).toBe("plan");
    expect(messagesText(events)).toBe("hi");
  });

  test("a configured field stays authoritative", () => {
    const message = { role: "assistant", content: "hi", reasoning: "noise", thoughts: "plan" };
    const { parts } = decodeResponse(
      { id: "c", choices: [{ message, finish_reason: "stop" }] },
      "chat",
      "openai",
      undefined,
      ["thoughts"],
    );
    expect(parts).toContainEqual({ type: "reasoning", text: "plan" });
  });
});

test("symptom: a Claude answer that searched its tools is lost to clients of other protocols", () => {
  const call = { type: "tool_use", id: "t1", name: "weather", input: { city: "Oslo" } };
  const hidden = [
    { type: "server_tool_use", id: "s1", name: "tool_search_tool_bm25", input: {} },
    { type: "tool_search_tool_result", tool_use_id: "s1", content: {} },
  ];
  const usage = { input_tokens: 3, output_tokens: 4 };
  const body = { content: [...hidden, call], stop_reason: "tool_use", usage };
  const unary: Json = encodeResponse(decodeResponse(body, "messages", "anthropic"), "chat", "m");
  expect(unary.choices[0]).toMatchObject({
    message: { tool_calls: [{ function: { name: "weather", arguments: '{"city":"Oslo"}' } }] },
    finish_reason: "tool_calls",
  });

  const start = (index: number, content_block: Json) => ({
    type: "content_block_start",
    index,
    content_block,
  });
  const input = { type: "input_json_delta", partial_json: '{"query":"w"}' };
  const events = [
    { type: "message_start", message: { usage } },
    start(0, hidden[0]),
    { type: "content_block_delta", index: 0, delta: input },
    { type: "content_block_stop", index: 0 },
    start(1, hidden[1]),
    { type: "content_block_stop", index: 1 },
    start(2, call),
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage },
    { type: "message_stop" },
  ];
  const translator = new StreamTranslator("messages", "responses", "anthropic", "m");
  const chunks = events.flatMap(
    (event) =>
      translator.consume({ event: event.type, id: "", data: JSON.stringify(event), wire: "" })
        .chunks,
  );
  const lines = Buffer.concat([...chunks, ...translator.finalize()])
    .toString()
    .trimEnd()
    .split("\n");
  expect(JSON.parse(lines.at(-1)!.slice(6)).response.output).toMatchObject([
    { type: "function_call", name: "weather", arguments: '{"city":"Oslo"}' },
  ]);
});
