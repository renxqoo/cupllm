import { describe, expect, test } from "bun:test";
import { StreamTranslator } from "../convert/stream.ts";
import { SSEParser } from "../wire/sse.ts";

type Json = ReturnType<typeof JSON.parse>;
type Target = "chat" | "messages" | "responses" | "gemini";

function convert(source: "chat" | "messages" | "responses", target: Target, events: Json[]) {
  const dialect = source === "messages" ? "anthropic" : "openai";
  const translator = new StreamTranslator(source, target, dialect, "m");
  const chunks = events.flatMap(
    (event) =>
      translator.consume({ event: event.type ?? "", id: "", data: JSON.stringify(event), wire: "" })
        .chunks,
  );
  if (source === "chat")
    chunks.push(...translator.consume({ event: "", id: "", data: "[DONE]", wire: "" }).chunks);
  chunks.push(...translator.finalize());
  return new SSEParser(1 << 24)
    .feed(Buffer.concat(chunks), true)
    .filter((event) => event.data !== "[DONE]")
    .map((event): Json => JSON.parse(event.data));
}

function readCalls(target: Target, events: Json[]) {
  if (target === "responses")
    return events
      .at(-1)
      .response.output.filter((item: Json) => item.type === "function_call")
      .map((item: Json) => [item.call_id, item.name, JSON.parse(item.arguments)]);
  if (target === "gemini")
    return events
      .flatMap((event) => event.candidates?.[0]?.content?.parts ?? [])
      .filter((part) => part.functionCall)
      .map(({ functionCall }) => [functionCall.id, functionCall.name, functionCall.args]);
  const starts = events.filter((event) => event.content_block?.type === "tool_use");
  return starts.map(({ index, content_block: { id, name } }) => [
    id,
    name,
    JSON.parse(
      events
        .filter((event) => event.index === index && event.delta?.type === "input_json_delta")
        .map((event) => event.delta.partial_json)
        .join(""),
    ),
  ]);
}

const call = (id: string, name: string, args: string, index?: number) => ({
  id,
  type: "function",
  function: { name, arguments: args },
  ...(index === undefined ? {} : { index }),
});
const chat = (delta: Json, finish_reason: string | null = null) => ({
  id: "c",
  choices: [{ index: 0, delta, finish_reason }],
});

describe("parallel calls from a Chat provider that does not number them", () => {
  for (const target of ["messages", "responses", "gemini"] as const) {
    for (const index of [undefined, 0])
      test(`symptom: ${target} client received one call with both names joined (index ${index})`, () => {
        const events = convert("chat", target, [
          chat({ tool_calls: [call("a", "f1", '{"n":', index)] }),
          chat({ tool_calls: [{ function: { arguments: "1}" } }] }),
          chat({ tool_calls: [call("b", "f2", '{"n":2}', index)] }),
          chat({}, "tool_calls"),
        ]);
        expect(readCalls(target, events)).toEqual([
          ["a", "f1", { n: 1 }],
          ["b", "f2", { n: 2 }],
        ]);
      });

    test(`${target}: a provider that repeats the name or ID on every chunk still sends one call`, () => {
      const events = convert("chat", target, [
        chat({ tool_calls: [call("a", "f1", '{"n":', 0)] }),
        chat({ tool_calls: [{ index: 0, id: "a", function: { arguments: "1}" } }] }),
        chat({}, "tool_calls"),
      ]);
      expect(readCalls(target, events)).toEqual([["a", "f1", { n: 1 }]]);
    });
  }
});

describe("a tool call cut off by the output limit", () => {
  const messages = [
    { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "a", name: "f", input: {} },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"n":1' },
    },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ];

  test("symptom: a Gemini client of a Claude stream received 502 instead of the answer", () => {
    const events = convert("messages", "gemini", messages);
    const parts = events.flatMap((event) => event.candidates?.[0]?.content?.parts ?? []);
    expect(parts.map((part) => part.text ?? "").join("")).toBe("hello");
    expect(parts.some((part) => part.functionCall)).toBe(false);
    expect(events.map((event) => event.candidates?.[0]?.finishReason).filter(Boolean)).toEqual([
      "MAX_TOKENS",
    ]);
  });

  test("symptom: the same arguments in an answer that claims to be complete discarded its text", () => {
    const complete = messages.map((event) =>
      event.type === "message_delta" ? { ...event, delta: { stop_reason: "tool_use" } } : event,
    );
    const parts = convert("messages", "gemini", complete).flatMap(
      (event) => event.candidates?.[0]?.content?.parts ?? [],
    );
    expect(parts.map((part) => part.text ?? "").join("")).toBe("hello");
    expect(parts.some((part) => part.functionCall)).toBe(false);
  });

  for (const target of ["messages", "gemini"] as const)
    test(`symptom: a Responses item marked completed inside an incomplete response broke ${target} clients`, () => {
      const item = {
        type: "function_call",
        id: "fc",
        call_id: "a",
        name: "f",
        arguments: '{"n":1',
      };
      const done = { ...item, status: "completed" };
      const events = convert("responses", target, [
        { type: "response.created", response: { id: "r", status: "in_progress" } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"n":1' },
        { type: "response.output_item.done", output_index: 0, item: done },
        {
          type: "response.incomplete",
          response: {
            id: "r",
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            output: [done],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ]);
      expect(JSON.stringify(events)).toContain(target === "gemini" ? "MAX_TOKENS" : "max_tokens");
    });
});

test("text scores held back behind an open tool call are merged in linear time", () => {
  const run = (tokens: number) => {
    const events = [
      chat({ tool_calls: [call("a", "f", '{"n":', 0)] }),
      ...Array.from({ length: tokens }, () => ({
        id: "c",
        choices: [
          {
            index: 0,
            delta: { content: "x" },
            logprobs: { content: [{ token: "x", logprob: -1, bytes: [120], top_logprobs: [] }] },
            finish_reason: null,
          },
        ],
      })),
      chat({ tool_calls: [{ index: 0, function: { arguments: "1}" } }] }),
      chat({}, "tool_calls"),
    ];
    const started = performance.now();
    convert("chat", "gemini", events);
    return performance.now() - started;
  };
  run(2_000);
  expect(run(40_000) / run(10_000)).toBeLessThan(9);
});
