import { expect, test } from "bun:test";
import { emptyOverrides, frame } from "../../../../tests/support/provider-stream.ts";
import { createProviderStream } from "../index.ts";
import type { Protocol } from "../values/index.ts";

function openStream(source: Protocol, target: Protocol) {
  return createProviderStream({
    source,
    target,
    usageDialect: source === "gemini" ? "gemini" : source === "messages" ? "anthropic" : "openai",
    model: "m",
    overrides: emptyOverrides,
    upstreamStatus: 200,
    includeChatUsage: true,
  });
}

test.each(["chat", "gemini"] as const)(
  "property: malformed Gemini usage cannot remove tool input, cache hits or double-charge thoughts for %s",
  (target) => {
    for (const repeat of [true, false]) {
      for (const inclusive of [true, false]) {
        for (const malformed of [
          undefined,
          { audio_seconds: -1 },
          { cachedContentTokenCount: -1 },
          { cachedContentTokenCount: 101 },
          { promptTokenCount: -1 },
          { toolUsePromptTokenCount: -1 },
        ]) {
          const stream = openStream("gemini", target);
          stream.consume(
            frame({
              candidates: [{ content: { parts: [{ text: "first" }] } }],
              usageMetadata: {
                promptTokenCount: 100,
                toolUsePromptTokenCount: 20,
                cachedContentTokenCount: 80,
              },
            }),
            true,
          );
          stream.consume(
            frame({
              candidates: [{ content: { parts: [{ text: "last" }] }, finishReason: "STOP" }],
              usageMetadata: {
                ...(repeat && { promptTokenCount: 100 }),
                candidatesTokenCount: 15,
                thoughtsTokenCount: 10,
                totalTokenCount: inclusive ? 135 : 145,
                ...malformed,
              },
            }),
            false,
          );
          stream.assertComplete();
          const output = inclusive ? "15" : "25";
          expect(
            stream.billingEvidence(),
            JSON.stringify({ repeat, inclusive, malformed }),
          ).toMatchObject({
            usage: {
              input_tokens: "40",
              cached_input_tokens: "80",
              output_tokens: output,
              reasoning_tokens: "10",
            },
            outputTokenFloor: output,
            finalOutputUsage: true,
          });
          expect(Boolean(stream.usageConflict)).toBe(Boolean(malformed));
        }
      }
    }
  },
);

test.each(["trailer", "repeated", "early total"] as const)(
  "property: Gemini %s counts cannot double-charge thoughts across frames",
  (mode) => {
    for (const [thoughts, total, output] of [
      [10, 135, "15"],
      [10, 145, "25"],
      [10, undefined, "25"],
      [15, 135, "15"],
    ] as const) {
      const counts = { candidatesTokenCount: 15, thoughtsTokenCount: thoughts };
      for (const bad of [false, true]) {
        const stream = openStream("gemini", "chat");
        stream.consume(
          frame({
            candidates: [{ content: { parts: [{ text: "first" }] } }],
            usageMetadata: {
              promptTokenCount: 100,
              toolUsePromptTokenCount: 20,
              cachedContentTokenCount: 80,
              ...(mode !== "trailer" && counts),
              ...(mode === "early total" && { totalTokenCount: total }),
            },
          }),
          true,
        );
        stream.consume(
          frame({
            candidates: [{ content: { parts: [{ text: "last" }] }, finishReason: "STOP" }],
            usageMetadata: {
              ...counts,
              ...(mode !== "trailer" && { totalTokenCount: total }),
              ...(bad && { audio_seconds: -1 }),
            },
          }),
          true,
        );
        if (mode === "trailer" && total !== undefined)
          stream.consume(frame({ usageMetadata: { totalTokenCount: total } }), true);
        stream.assertComplete();
        expect(stream.billingEvidence(), JSON.stringify({ total, bad, thoughts })).toMatchObject({
          usage: {
            input_tokens: "40",
            cached_input_tokens: "80",
            output_tokens: output,
            reasoning_tokens: String(thoughts),
          },
          outputTokenFloor: output,
          finalOutputUsage: true,
        });
        expect(Boolean(stream.usageConflict)).toBe(bad);
      }
    }
  },
);

const geminiAnswer = {
  candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }],
};

for (const target of ["chat", "gemini"] as const)
  for (const output of [15, 25])
    test.each([1, 10, 20])(
      `property: split Gemini totals for %i tool tokens keep ${output} output tokens on ${target}`,
      (tool) => {
        const fields = Object.entries({
          promptTokenCount: 100,
          toolUsePromptTokenCount: tool,
          cachedContentTokenCount: 80,
          candidatesTokenCount: 15,
          thoughtsTokenCount: 10,
          totalTokenCount: 100 + tool + output,
        });
        for (let mask = 1; mask < 2 ** fields.length - 1; mask++) {
          const first = Object.fromEntries(fields.filter((_, i) => mask & (1 << i)));
          const last = Object.fromEntries(fields.filter((_, i) => !(mask & (1 << i))));
          for (const checkpoint of [false, true]) {
            const stream = openStream("gemini", target);
            const detail = JSON.stringify({ first, last, checkpoint });
            stream.consume(frame({ ...geminiAnswer, usageMetadata: first }), true);
            if (checkpoint) stream.billingEvidence();
            stream.consume(frame({ usageMetadata: last }), true);
            stream.assertComplete();
            expect(stream.billingEvidence(), detail).toMatchObject({
              usage: {
                input_tokens: String(20 + tool),
                cached_input_tokens: "80",
                output_tokens: String(output),
                reasoning_tokens: "10",
              },
              finalOutputUsage: true,
              outputTokenFloor: String(output),
            });
            expect(stream.usageConflict, detail).toBeUndefined();
          }
        }
      },
    );

test.each(["first", "last"] as const)(
  "an invalid duration in the %s Gemini frame cannot erase an earlier inclusive total",
  (bad) => {
    const stream = openStream("gemini", "chat");
    stream.consume(
      frame({
        ...geminiAnswer,
        usageMetadata: {
          promptTokenCount: 120,
          thoughtsTokenCount: 10,
          totalTokenCount: 135,
          ...(bad === "first" && { audio_seconds: -1 }),
        },
      }),
      true,
    );
    stream.consume(
      frame({
        usageMetadata: { candidatesTokenCount: 15, ...(bad === "last" && { audio_seconds: -1 }) },
      }),
      true,
    );
    stream.assertComplete();
    expect(stream.billingEvidence()).toMatchObject({
      usage: { input_tokens: "120", reasoning_tokens: "10", output_tokens: "15" },
      finalOutputUsage: true,
      outputTokenFloor: "15",
    });
    expect(stream.usageConflict?.code).toBe("invalid_upstream_usage");
  },
);

test.each([135, 145])(
  "a bad duration between Gemini candidates and total %i cannot erase the candidate count",
  (totalTokenCount) => {
    const stream = openStream("gemini", "chat");
    stream.consume(
      frame({
        ...geminiAnswer,
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 15, thoughtsTokenCount: 10 },
      }),
      true,
    );
    stream.consume(
      frame({ usageMetadata: { audio_seconds: -1, cachedContentTokenCount: 80 } }),
      true,
    );
    stream.consume(frame({ usageMetadata: { totalTokenCount } }), true);
    stream.assertComplete();
    const output = totalTokenCount === 135 ? "15" : "25";
    expect(stream.billingEvidence()).toMatchObject({
      usage: {
        input_tokens: "40",
        cached_input_tokens: "80",
        output_tokens: output,
        reasoning_tokens: "10",
      },
      finalOutputUsage: true,
      outputTokenFloor: output,
    });
    expect(stream.usageConflict?.code).toBe("invalid_upstream_usage");
  },
);

test("a missing Gemini trailer still leaves an unmatched total in conflict at end of input", () => {
  const stream = openStream("gemini", "chat");
  stream.consume(
    frame({
      ...geminiAnswer,
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 15, totalTokenCount: 135 },
    }),
    true,
  );
  stream.billingEvidence();
  expect(stream.usageConflict).toBeUndefined();
  stream.assertComplete();
  expect(stream.billingEvidence().usage).toMatchObject({
    input_tokens: "100",
    output_tokens: "15",
  });
  expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
});

test("a later inclusive Gemini total cannot lower a confirmed exclusive count", () => {
  const stream = openStream("gemini", "chat");
  for (const totalTokenCount of [145, 135]) {
    stream.consume(
      frame({
        candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }],
        usageMetadata: {
          promptTokenCount: 120,
          candidatesTokenCount: 15,
          thoughtsTokenCount: 10,
          totalTokenCount,
        },
      }),
      true,
    );
  }
  stream.assertComplete();
  expect(stream.billingEvidence()).toMatchObject({
    outputTokenFloor: "25",
    finalOutputUsage: false,
  });
  expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
});

test.each(["inner", "outer", "conflicting"] as const)(
  "property: %s duration error cannot erase Responses usage split across the event and response",
  (bad) => {
    const stream = openStream("responses", "chat");
    stream.consume(
      frame({
        type: "response.completed",
        response: {
          id: "resp_envelope",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "answer" }],
            },
          ],
          usage: { input_tokens: 100, audio_seconds: bad === "inner" ? -1 : 2 },
        },
        usage: {
          output_tokens: 10,
          total_tokens: 110,
          input_tokens_details: { cached_tokens: 20, cache_write_tokens: 30 },
          audio_ms: bad === "outer" ? -1 : 3000,
        },
      }),
      true,
    );
    stream.assertComplete();
    const evidence = stream.billingEvidence();
    expect(stream.usageConflict).toBeDefined();
    expect(evidence.usage).toEqual({
      input_tokens: "50",
      cached_input_tokens: "20",
      cache_write_tokens: "30",
      output_tokens: "10",
    });
    expect(evidence.finalOutputUsage).toBe(true);
  },
);

test.each(["chat", "messages"] as const)(
  "a replacement write total during Messages recovery retains the prompt and cache reads for %s",
  (target) => {
    for (const writes of [0, 6, 7, 8]) {
      for (const malformed of [false, true]) {
        const stream = openStream("messages", target);
        const send = (type: string, body: object = {}) =>
          stream.consume(frame({ type, ...body }, type), true);
        send("message_start", {
          message: {
            id: "msg",
            role: "assistant",
            content: [],
            usage: {
              input_tokens: 1000,
              cache_read_input_tokens: 200,
              cache_creation_input_tokens: 7,
              cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 2 },
            },
          },
        });
        send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "answer" } });
        send("content_block_stop", { index: 0 });
        send("message_delta", {
          delta: { stop_reason: "end_turn" },
          usage: {
            output_tokens: 12,
            cache_creation_input_tokens: writes,
            ...(malformed && { audio_seconds: -1 }),
          },
        });
        send("message_stop");
        stream.assertComplete();
        expect(stream.billingEvidence().usage, JSON.stringify({ writes, malformed })).toEqual({
          input_tokens: "1000",
          cached_input_tokens: "200",
          cache_write_tokens: String(writes),
          output_tokens: "12",
          ...(writes === 7 && { cache_write_5m_tokens: "5", cache_write_1h_tokens: "2" }),
        });
      }
    }
  },
);

test.each(["chat", "responses"] as const)(
  "a malformed cache hit cannot erase a final Responses output count in the other usage object for %s",
  (target) => {
    for (const innerOutput of [true, false]) {
      const stream = openStream("responses", target);
      const input = { input_tokens: 100 };
      const output = {
        output_tokens: 10000,
        total_tokens: 10100,
        input_tokens_details: { cached_tokens: -1 },
      };
      stream.consume(
        frame({
          type: "response.completed",
          response: {
            id: "resp_envelope",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "answer" }],
              },
            ],
            usage: innerOutput ? output : input,
          },
          usage: innerOutput ? input : output,
        }),
        true,
      );
      stream.assertComplete();
      expect(stream.billingEvidence()).toMatchObject({
        usage: { input_tokens: "100", output_tokens: "10000" },
        outputTokenFloor: "10000",
        finalOutputUsage: true,
      });
    }
  },
);
