import { expect, test } from "bun:test";
import { SSEParser } from "../wire/sse.ts";
import { StreamTranslator } from "../convert/stream.ts";

function consume(translator: StreamTranslator, frame: Record<string, unknown>) {
  const data = JSON.stringify(frame);
  return translator.consume({ event: String(frame.type ?? "message"), id: "", data, wire: "" });
}

function terminal(output: unknown[]) {
  return {
    type: "response.completed",
    response: {
      status: "completed",
      output,
      usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
    },
  };
}

function convert(translator: StreamTranslator, frames: Record<string, unknown>[]) {
  const chunks = frames.flatMap((frame) => consume(translator, frame).chunks);
  return new SSEParser().feed(Buffer.concat([...chunks, ...translator.finalize()]), true);
}

const targets = ["chat", "messages", "gemini"] as const;

test.each(targets)(
  "symptom: a %s answer was lost because the final Responses output omitted or moved what was streamed",
  (target) => {
    const evidence = [
      [
        { type: "response.output_text.delta", delta: "already visible" },
        { type: "message", content: [{ type: "output_text", text: "already visible" }] },
      ],
      [
        { type: "response.reasoning_summary_text.delta", delta: "already visible" },
        { type: "reasoning", summary: [{ type: "summary_text", text: "already visible" }] },
      ],
      [
        {
          type: "response.output_item.added",
          item: { type: "function_call", call_id: "call_one", name: "lookup", arguments: "{}" },
        },
        { type: "function_call", call_id: "call_one", name: "lookup", arguments: "{}" },
      ],
    ] as const;
    for (const [delta, item] of evidence) {
      for (const outputIndex of [0, 1, 2]) {
        const padding = Array.from({ length: outputIndex }, () => ({
          type: "message",
          content: [],
        }));
        const frame = { ...delta, output_index: outputIndex };
        const visible = /already visible|"name":"lookup"/g;
        for (const output of [[...padding, item], padding, [...padding, padding, item].flat()]) {
          const events = convert(new StreamTranslator("responses", target, "openai", "m"), [
            frame,
            terminal(output),
          ]);
          const wire = events.map(({ data }) => data).join("\n");
          expect(wire.match(visible), `${outputIndex} ${JSON.stringify(output)}`).toHaveLength(1);
        }
      }
    }
  },
);

test.each(targets)(
  "property: a Responses terminal snapshot preserves tool calls, reasoning, and exact arguments in %s across preceding frame subsets",
  (target) => {
    const reasoning = {
      type: "reasoning",
      summary: [{ type: "summary_text", text: "planned, then completed" }],
    };
    const call = {
      type: "function_call",
      call_id: "call_ready",
      name: "finish_work",
      arguments: '{"task":9007199254740993}',
    };
    for (const preceding of [
      [],
      [
        { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "planned, " },
        { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"task":' },
      ],
      [
        {
          type: "response.reasoning_summary_text.delta",
          output_index: 0,
          delta: "planned, then completed",
        },
        { type: "response.output_item.done", output_index: 1, item: call },
      ],
    ]) {
      const events = convert(new StreamTranslator("responses", target, "openai", "m"), [
        ...preceding,
        terminal([reasoning, call]),
      ]);
      const chatDeltas = events
        .filter(({ data }) => data !== "[DONE]")
        .map(({ data }) => JSON.parse(data).choices?.[0]?.delta ?? {});
      const reasons = events.flatMap(({ data }) => {
        if (data === "[DONE]") return [];
        const frame = JSON.parse(data);
        if (target === "messages") return frame.delta?.thinking ?? [];
        if (target === "gemini")
          return (
            frame.candidates?.[0]?.content?.parts
              ?.filter((part: { thought?: boolean }) => part.thought)
              .map((part: { text: string }) => part.text) ?? []
          );
        return frame.choices?.[0]?.delta?.reasoning_content ?? [];
      });
      expect(reasons.join("")).toBe("planned, then completed");
      const wire = events.map(({ data }) => data).join("\n");
      expect(wire.match(/finish_work/g) ?? []).toHaveLength(1);
      expect(wire.match(/call_ready/g) ?? []).toHaveLength(1);
      expect(wire.match(/9007199254740993/g) ?? []).toHaveLength(1);
      if (target === "chat") {
        const args = chatDeltas
          .flatMap((delta) => delta.tool_calls ?? [])
          .map((entry) => entry.function.arguments)
          .join("");
        expect(args).toBe(call.arguments);
      }
    }
  },
);

test.each(targets)(
  "property: unsupported terminal Responses items and content fail conversion to %s instead of disappearing",
  (target) => {
    for (const output of [
      [{ type: "unexpected_tool" }],
      [{ type: "message", content: [{ type: "unexpected_content" }] }],
    ]) {
      const translator = new StreamTranslator("responses", target, "openai", "m");
      expect(() => convert(translator, [terminal(output)])).toThrow(
        expect.objectContaining({ status: 502, code: "conversion_loss" }),
      );
    }
  },
);

test.each(targets)(
  "symptom: an empty Responses terminal text snapshot discarded the streamed text in %s",
  (target) => {
    for (const chunks of [["already delivered"], ["雪", "🙂"], ["0", "1", "2"]]) {
      const snapshot = (text: string) =>
        terminal([{ type: "message", content: [{ type: "output_text", text }] }]);
      const deltas = chunks.map((delta) => ({
        type: "response.output_text.delta",
        output_index: 0,
        content_index: 0,
        delta,
      }));
      for (const content of [chunks.join(""), ""]) {
        const events = convert(new StreamTranslator("responses", target, "openai", "m"), [
          ...deltas,
          snapshot(content),
        ]);
        const wire = events.map(({ data }) => data).join("\n");
        for (const chunk of chunks) expect(wire).toContain(`"${chunk}"`);
      }
    }
  },
);

test.each(targets)(
  "symptom: missing or empty Responses terminal reasoning discarded the answer in %s",
  (target) => {
    for (const reasoning of [
      { summary: [] },
      { content: [{ type: "reasoning_text", text: "different" }] },
      { summary: null },
    ]) {
      const translator = new StreamTranslator("responses", target, "openai", "m");
      consume(translator, {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        delta: "planning",
      });
      const events = convert(translator, [terminal([{ type: "reasoning", ...reasoning }])]);
      expect(events.map(({ data }) => data).join("\n")).not.toContain("different");
    }
  },
);

test.each(["messages", "gemini"] as const)(
  "property: Responses content state is bounded for %s despite reusing one output index",
  (target) => {
    const translator = new StreamTranslator("responses", target, "openai", "m");
    for (let i = 0; i < 4096; i++) {
      consume(translator, {
        type: "response.output_text.delta",
        output_index: 0,
        content_index: 2 * i,
        delta: "x",
      });
    }
    for (const index of [60, 90, 120]) {
      consume(translator, {
        type: "response.output_text.delta",
        output_index: 0,
        content_index: index,
        delta: "same lane",
      });
    }
    expect(() =>
      consume(translator, {
        type: "response.output_text.delta",
        output_index: 0,
        content_index: 8192,
        delta: "overflow",
      }),
    ).toThrow(expect.objectContaining({ status: 502, code: "conversion_limit" }));
  },
);

test("property: anonymous Gemini calls with distinct signatures survive independently and repeated snapshots stay idempotent", () => {
  for (const replicas of [1, 2, 5]) {
    for (const count of [2, 3, 7]) {
      const translator = new StreamTranslator("gemini", "chat", "gemini", "m");
      const functionCall = { name: "same_tool", args: { q: "same" } };
      const frames = Array.from({ length: count }, (_, i) => ({
        candidates: [
          {
            index: 0,
            content: {
              role: "model",
              parts: [
                {
                  functionCall,
                  thoughtSignature: Buffer.from(`signed-call-${i}`).toString("base64"),
                },
              ],
            },
          },
        ],
      })).flatMap((frame) => Array.from({ length: replicas }, () => frame));
      const events = convert(translator, [
        ...frames,
        {
          candidates: [{ index: 0, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4 },
        },
      ]);
      const calls = events
        .filter(({ data }) => data !== "[DONE]")
        .flatMap(({ data }) => JSON.parse(data).choices[0]?.delta?.tool_calls ?? []);
      expect(calls).toHaveLength(count);
      expect(new Set(calls.map((call) => call.id)).size).toBe(count);
      expect(calls.map((call) => call.function.name)).toEqual(Array(count).fill("same_tool"));
    }
  }
});

test.each(targets)(
  "symptom: a streamed tool call was lost in %s because the final Responses snapshot contradicts it",
  (target) => {
    const call = {
      type: "function_call",
      call_id: "call_ready",
      name: "finish_work",
      arguments: '{"task":9007199254740993}',
    };
    for (const changed of [
      { ...call, arguments: "" },
      { ...call, arguments: '{"task":9007199254740992}' },
      { ...call, name: "other_work" },
      { ...call, call_id: "call_other" },
    ]) {
      for (const event of ["response.output_item.added", "response.output_item.done"]) {
        const events = convert(new StreamTranslator("responses", target, "openai", "m"), [
          { type: event, output_index: 0, item: call },
          terminal([changed]),
        ]);
        const wire = events.map(({ data }) => data).join("\n");
        expect(wire.match(/finish_work/g)).toHaveLength(1);
        expect(wire.match(/9007199254740993/g)).toHaveLength(1);
        expect(wire).not.toMatch(/other_work|call_other|9007199254740992/);
      }
    }
  },
);

test.each(["messages", "gemini"] as const)(
  "property: a Responses tool already emitted to %s on an item-less done marker is not sent again for a different terminal snapshot",
  (target) => {
    for (const args of ["{}", '{"quoted":"exact"}']) {
      const call = { type: "function_call", call_id: "call_ready", name: "ready", arguments: args };
      const preceding = [
        { type: "response.output_item.added", output_index: 0, item: call },
        { type: "response.output_item.done", output_index: 0 },
      ];
      const control = new StreamTranslator("responses", target, "openai", "m");
      expect(convert(control, [...preceding, terminal([call])]).length).toBeGreaterThan(0);
      const translator = new StreamTranslator("responses", target, "openai", "m");
      consume(translator, preceding[0]!);
      const done = consume(translator, preceding[1]!);
      expect(Buffer.concat(done.chunks).toString("utf8")).toContain("call_ready");
      const rest = convert(translator, [terminal([{ ...call, arguments: args + " " }])]);
      expect(rest.map(({ data }) => data).join("\n")).not.toContain("call_ready");
    }
  },
);

test("symptom: responses -> chat streaming duplicates reasoning when both summary and raw reasoning deltas arrive", () => {
  const rawEvent = "response.reasoning_text.delta";
  const summaryEvent = "response.reasoning_summary_text.delta";
  for (const count of [1, 2, 5]) {
    for (const first of [rawEvent, summaryEvent]) {
      for (const thinkingDisplay of [undefined, "summarized"] as const) {
        const translator = new StreamTranslator("responses", "chat", "openai", "m1", {
          thinkingDisplay,
        });
        const chunks: Uint8Array[] = [];
        const send = (type: string, body: Record<string, unknown>) => {
          const data = JSON.stringify({ type, ...body });
          chunks.push(
            ...translator.consume({
              event: type,
              id: "",
              data,
              wire: `event: ${type}\ndata: ${data}\n\n`,
            }).chunks,
          );
        };
        const expected: string[] = [];
        const output = Array.from({ length: count }, (_, index) => {
          const raw = ` raw-${index}🧪`;
          const summary = ` summary-${index}界`;
          const order =
            index % 2 === 0
              ? [first, first === rawEvent ? summaryEvent : rawEvent]
              : [first === rawEvent ? summaryEvent : rawEvent, first];
          const snapshotOnly = index === count - 1 && count > 1;
          if (!snapshotOnly) {
            for (const event of order) {
              send(event, { output_index: index, delta: event === rawEvent ? raw : summary });
            }
          }
          expected.push(
            snapshotOnly || thinkingDisplay === "summarized" || order[0] === summaryEvent
              ? summary
              : raw,
          );
          return {
            type: "reasoning",
            summary: [{ type: "summary_text", text: summary }],
            content: [{ type: "reasoning_text", text: raw }],
          };
        });
        send("response.completed", {
          response: {
            id: "r1",
            status: "completed",
            output: [
              ...output,
              { type: "message", content: [{ type: "output_text", text: "Hi" }] },
            ],
            usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
          },
        });
        chunks.push(...translator.finalize());
        const events = new SSEParser().feed(Buffer.concat(chunks), true);
        const deltas = events
          .filter((event) => event.data !== "[DONE]")
          .map((event) => JSON.parse(event.data).choices?.[0]?.delta);
        expect(deltas.flatMap((delta) => delta?.reasoning_content ?? [])).toEqual(expected);
        expect(deltas.flatMap((delta) => delta?.content ?? []).join("")).toBe("Hi");
        expect(events.filter((event) => event.data === "[DONE]")).toHaveLength(1);
      }
    }
  }
});

test("symptom: Gemini tool streams reject a terminal total whose candidate count includes prior thoughts", () => {
  for (const cached of [0, 12, 1280]) {
    const prompt = cached + 92;
    const translator = new StreamTranslator("gemini", "chat", "gemini", "m", {
      includeChatUsage: true,
    });
    const events = convert(translator, [
      ...[1, 2].map((thoughts) => ({
        candidates: [{ content: { parts: [{ thought: true, text: "consider" }] } }],
        usageMetadata: {
          promptTokenCount: prompt,
          cachedContentTokenCount: cached,
          candidatesTokenCount: 0,
          thoughtsTokenCount: thoughts,
          totalTokenCount: prompt + thoughts,
        },
      })),
      {
        candidates: [
          {
            content: { parts: [{ functionCall: { name: "read", args: { path: "index.txt" } } }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: prompt,
          cachedContentTokenCount: cached,
          candidatesTokenCount: 10,
          thoughtsTokenCount: 2,
          totalTokenCount: prompt + 10,
        },
      },
    ]);
    translator.assertComplete();
    translator.assertUsageTotal(translator.usage);
    expect(translator.usage).toMatchObject({
      input_tokens: "92",
      cached_input_tokens: String(cached),
      output_tokens: "10",
      reasoning_tokens: "2",
    });
    expect(events.some((event) => event.data.includes("index.txt"))).toBe(true);
    expect(events.at(-1)?.data).toBe("[DONE]");
  }
});
