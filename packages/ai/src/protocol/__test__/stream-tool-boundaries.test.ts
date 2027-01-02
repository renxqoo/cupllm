import { describe, expect, test } from "bun:test";
import { emptyOverrides, frame, sse } from "../../../../../tests/support/provider-stream.ts";
import { createProviderStream } from "../../index.ts";
import { SSEParser } from "../wire/sse.ts";

type Json = ReturnType<typeof JSON.parse>;
type Target = "chat" | "messages" | "responses" | "gemini";

function convert(source: "chat" | "messages" | "responses", target: Target, events: Json[]) {
  const dialect = source === "messages" ? "anthropic" : "openai";
  const stream = createProviderStream({
    source,
    target,
    usageDialect: dialect,
    model: "m",
    overrides: emptyOverrides,
    upstreamStatus: 200,
    includeChatUsage: false,
  });
  const chunks = events.flatMap((event) => stream.consume(frame(event), true).chunks);
  if (source === "chat") chunks.push(...stream.consume(sse("[DONE]"), true).chunks);
  chunks.push(...stream.finalize());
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

const call = (id: string | undefined, name: string, args: string, index?: number) => ({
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

    test(`property: ${target} keeps interleaved arguments with their Chat call ID even when indices collide`, () => {
      const first = '{"q":"🌍"}';
      const second = '{"n":1234}';
      for (const [a, b] of [
        [undefined, undefined],
        [0, 0],
        [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
        [1, 0],
      ] as const) {
        for (let cut = 1; cut < first.length; cut++) {
          for (const reverse of [false, true]) {
            const tail = [call("a", "", first.slice(cut), a), call("b", "", second.slice(cut), b)];
            const events = convert("chat", target, [
              chat({
                tool_calls: [
                  call("a", "f1", first.slice(0, cut), a),
                  call("b", "f2", second.slice(0, cut), b),
                ],
              }),
              chat({ tool_calls: reverse ? tail.reverse() : tail }),
              chat({}, "tool_calls"),
            ]);
            const expected = [
              ["a", "f1", { q: "🌍" }],
              ["b", "f2", { n: 1234 }],
            ];
            if (target === "responses" && a === 1) expected.reverse();
            expect(
              readCalls(target, events),
              `indices=${a},${b}, cut=${cut}, reverse=${reverse}`,
            ).toEqual(expected);
          }
        }
      }
    });

    test(`property: ${target} separates parallel Chat calls with missing or late IDs in aligned arrays`, () => {
      for (const count of [2, 3, 5]) {
        const names = Array.from({ length: count }, (_, i) => "find_" + i);
        for (const index of [undefined, 0, Number.MAX_SAFE_INTEGER]) {
          for (const arrival of ["never", "start", "end"]) {
            for (let cut = 1; cut < names[0]!.length; cut++) {
              const events = convert("chat", target, [
                chat({
                  tool_calls: names.map((name, i) =>
                    call(
                      arrival === "start" ? "c" + i : undefined,
                      name.slice(0, cut),
                      '{"n":',
                      index,
                    ),
                  ),
                }),
                chat({
                  tool_calls: names.map((name, i) =>
                    call(arrival === "end" ? "c" + i : undefined, name.slice(cut), i + "}", index),
                  ),
                }),
                chat({}, "tool_calls"),
              ]);
              const calls: Json[] = readCalls(target, events);
              const label = `count=${count} index=${index} arrival=${arrival} cut=${cut}`;
              expect(
                calls.map(([, name, args]) => [name, args]),
                label,
              ).toEqual(names.map((name, n) => [name, { n }]));
              const ids = calls.map(([id]) => id);
              if (arrival === "never") {
                expect(new Set(ids).size, label).toBe(count);
                for (const id of ids) expect(id, label).toMatch(/\S/);
              } else expect(ids, label).toEqual(names.map((_, i) => "c" + i));
            }
          }
        }
      }
    });

    test(`property: ${target} keeps the original ID across index changes and splits a new ID-only header`, () => {
      const args = '{"v":"雪"}';
      for (const index of [undefined, 0, 7]) {
        for (let cut = 1; cut < args.length; cut++) {
          const events = convert("chat", target, [
            chat({ tool_calls: [call("a", "find", args.slice(0, cut), index)] }),
            chat({ tool_calls: [call("a", "", args.slice(cut), 3)] }),
            chat({ tool_calls: [{ index, id: "b", type: "function" }] }),
            chat({ tool_calls: [call(undefined, "other", "{}", index)] }),
            chat({}, "tool_calls"),
          ]);
          expect(readCalls(target, events), `index=${index} cut=${cut}`).toEqual([
            ["a", "find", { v: "雪" }],
            ["b", "other", {}],
          ]);
        }
      }
    });

    test(`property: ${target} treats repeated blank Chat IDs as missing across independent calls`, () => {
      for (const blank of ["  ", "\t", "\u3000"]) {
        const events = convert("chat", target, [
          chat({ tool_calls: [call(blank, "find", "{}", 0), call(blank, "other", "{}", 1)] }),
          chat({}, "tool_calls"),
        ]);
        const calls = readCalls(target, events);
        expect(calls, JSON.stringify(blank)).toEqual([
          [expect.stringMatching(/\S/), "find", {}],
          [expect.stringMatching(/\S/), "other", {}],
        ]);
        expect(calls[0][0]).not.toBe(calls[1][0]);
      }
    });

    test(`property: ${target} routes anonymous fragments after a stable Chat ID moves to a free index`, () => {
      const args = '{"n":1234}';
      for (const moved of [3, 7, Number.MAX_SAFE_INTEGER]) {
        for (let cut = 1; cut < args.length; cut++) {
          const events = convert("chat", target, [
            chat({ tool_calls: [call("a", "find", "", 0), call("b", "other", "{}", 1)] }),
            chat({ tool_calls: [call("a", "", args.slice(0, cut), moved)] }),
            chat({ tool_calls: [call(undefined, "", args.slice(cut), moved)] }),
            chat({}, "tool_calls"),
          ]);
          expect(readCalls(target, events), `moved=${moved} cut=${cut}`).toEqual([
            ["a", "find", { n: 1234 }],
            ["b", "other", {}],
          ]);
        }
      }
    });

    test(`property: ${target} keeps aligned Chat calls when one array omits all indices`, () => {
      for (const count of [2, 3, 5]) {
        for (const numberedFirst of [true, false]) {
          const ids = Array.from({ length: count }, (_, i) => "c" + i);
          const events = convert("chat", target, [
            chat({
              tool_calls: ids.map((id, i) =>
                call(id, "find", '{"n":', numberedFirst ? i : undefined),
              ),
            }),
            chat({
              tool_calls: ids.map((_, i) =>
                call(undefined, "_" + i, String(i + 1), numberedFirst ? undefined : i),
              ),
            }),
            ...ids.map((_, i) => chat({ tool_calls: [call(undefined, "", i + "}", i)] })),
            chat({}, "tool_calls"),
          ]);
          expect(
            readCalls(target, events),
            `count=${count} numberedFirst=${numberedFirst}`,
          ).toEqual(ids.map((id, i) => [id, "find_" + i, { n: i * 11 + 10 }]));
        }
      }
    });

    test(`${target}: a provider that repeats the ID on every chunk still sends one call`, () => {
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

test("property: an anonymous Chat argument does not consume another call's explicit ID from the same array", () => {
  for (const index of [undefined, 0, 63]) {
    for (let n = 2; n <= 5; n++) {
      const ids = Array.from({ length: n }, (_, i) => "id" + i);
      for (let anonymous = 0; anonymous < n; anonymous++) {
        const heads = ids.map((id, i) => call(id, "f" + i, '{"x":', index));
        const tails = ids
          .map((id, i) => call(i === anonymous ? undefined : id, "", i + "}", index))
          .reverse();
        const events = convert("chat", "messages", [
          chat({ tool_calls: heads }),
          chat({ tool_calls: tails }),
          chat({}, "tool_calls"),
        ]);
        expect(
          readCalls("messages", events),
          `index=${index} n=${n} anonymous=${anonymous}`,
        ).toEqual(ids.map((id, i) => [id, "f" + i, { x: i }]));
      }
    }
  }
});

test("property: interleaved Chat arrays keep each colliding index's own parallel positions", () => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const heads = [0, 1].map((index) =>
      chat({
        tool_calls: [0, 1].map((i) => call("c" + index + i, "find", '{"n":', index)),
      }),
    );
    const tails = order.map((index) =>
      chat({
        tool_calls: [0, 1].map((i) => call(undefined, "", 2 * index + i + "}", index)),
      }),
    );
    const events = convert("chat", "gemini", [...heads, ...tails, chat({}, "tool_calls")]);
    expect(readCalls("gemini", events), String(order)).toEqual([
      ["c00", "find", { n: 0 }],
      ["c01", "find", { n: 1 }],
      ["c10", "find", { n: 2 }],
      ["c11", "find", { n: 3 }],
    ]);
  }
});
