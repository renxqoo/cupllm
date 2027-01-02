import { describe, expect, test } from "bun:test";
import { createProviderStream } from "../index.ts";
import { recoverUsage } from "../protocol/usage/recover.ts";
import type { MergedProviderOverrides } from "../provider/request-config.ts";
import { emptyOverrides, frame, sse } from "../../../../tests/support/provider-stream.ts";

const openGemini = () =>
  createProviderStream({
    source: "gemini",
    target: "gemini",
    usageDialect: "gemini",
    model: "gemini-2.5-pro",
    overrides: emptyOverrides,
    upstreamStatus: 200,
    includeChatUsage: false,
  });

function openChat(overrides = emptyOverrides) {
  return createProviderStream({
    source: "chat",
    target: "chat",
    usageDialect: "openai",
    model: "m",
    overrides,
    upstreamStatus: 200,
    includeChatUsage: true,
  });
}

const aliasOverrides: MergedProviderOverrides = {
  ...emptyOverrides,
  usage_aliases: [{ source_path: "meta.out_tokens", target: "output_tokens" }],
};

describe("Stream usage conflict recovery properties", () => {
  test("Gemini adds separately reported thoughts once when the supplied total is inconsistent", () => {
    for (const [candidates, thoughts] of [
      [50, 100],
      [1, 500],
      [250, 250],
      [251, 250],
    ] as const) {
      const stream = openGemini();
      stream.consume(
        frame({
          candidates: [
            { index: 0, content: { parts: [{ text: "answer" }] }, finishReason: "STOP" },
          ],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: candidates,
            thoughtsTokenCount: thoughts,
            totalTokenCount: candidates,
          },
        }),
        true,
      );
      stream.assertComplete();
      const ev = stream.billingEvidence();
      const expected = String(candidates + thoughts);
      expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
      expect(ev.outputTokenFloor).toBe(expected);
      expect(ev.usage?.output_tokens).toBe(expected);
      expect(ev.usage?.reasoning_tokens).toBe(String(thoughts));
      expect(ev.finalOutputUsage).toBe(true);
    }
  });

  for (const thoughts of [1, 100, 150]) {
    test(
      "Gemini counts " + thoughts + " inclusive thoughts once even after a metadata conflict",
      () => {
        for (const pending of [false, true]) {
          const stream = openGemini();
          if (pending)
            stream.consume(
              frame({
                candidates: [
                  { index: 0, content: { parts: [{ thought: true, text: "thinking" }] } },
                ],
              }),
              true,
            );
          stream.consume(
            frame({
              candidates: [
                { index: 0, content: { parts: [{ text: "answer" }] }, finishReason: "STOP" },
              ],
              usageMetadata: {
                promptTokenCount: 10,
                candidatesTokenCount: 150,
                thoughtsTokenCount: thoughts,
                totalTokenCount: 160,
                promptTokensDetails: [{ modality: "AUDIO", tokenCount: 99 }],
              },
            }),
            true,
          );
          stream.assertComplete();
          const evidence = stream.billingEvidence();
          expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
          expect(evidence.outputTokenFloor).toBe("150");
          expect(evidence.usage?.output_tokens).toBe("150");
          expect(evidence.usage?.reasoning_tokens).toBe(String(thoughts));
          expect(evidence.finalOutputUsage).toBe(true);
        }
      },
    );
  }

  for (const candidates of [1, 40, 49]) {
    test(
      "Gemini regressed candidates 50 to " +
        candidates +
        " cannot replace the previous output floor",
      () => {
        const stream = openGemini();
        for (const count of [50, candidates]) {
          stream.consume(
            frame({
              candidates: [
                {
                  index: 0,
                  content: { parts: [{ text: count === 50 ? "part 1" : " part 2" }] },
                  ...(count === 50 ? {} : { finishReason: "STOP" }),
                },
              ],
              usageMetadata: {
                promptTokenCount: 10,
                candidatesTokenCount: count,
                thoughtsTokenCount: 100,
                totalTokenCount: 110 + count,
              },
            }),
            true,
          );
        }
        stream.assertComplete();
        const evidence = stream.billingEvidence();
        expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
        expect(evidence.outputTokenFloor).toBe("150");
        expect(evidence.usage?.output_tokens).toBeUndefined();
        expect(evidence.finalOutputUsage).toBe(false);
      },
    );
  }

  test.each([1, 5, 100])(
    "Gemini leaves %i tokens provisional when prior thoughts were never metered",
    (count) => {
      const missingThoughts = openGemini();
      missingThoughts.consume(
        frame({
          candidates: [
            { index: 0, content: { parts: [{ thought: true, text: "thinking deeply" }] } },
          ],
        }),
        true,
      );
      missingThoughts.consume(
        frame({
          candidates: [{ index: 0, content: { parts: [{ text: "done" }] }, finishReason: "STOP" }],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: count,
            totalTokenCount: count,
          },
        }),
        true,
      );
      missingThoughts.assertComplete();
      const evThought = missingThoughts.billingEvidence();
      expect(missingThoughts.usageConflict?.code).toBe("usage_alias_conflict");
      expect(evThought.outputTokenFloor).toBe(String(count));
      expect(evThought.usage?.output_tokens).toBeUndefined();
      expect(evThought.finalOutputUsage).toBe(false);
    },
  );

  test("symptom: aliased output followed by streaming output clears finality on replace boundary and never masks large delivery", () => {
    for (const terminal of [undefined, 5, 19, 20, 21, 5100]) {
      const stream = openChat(aliasOverrides);
      stream.consume(
        frame({
          choices: [{ index: 0, delta: { content: "hi" } }],
          usage: { prompt_tokens: -1 },
          meta: { out_tokens: 20 },
        }),
        true,
      );
      stream.consume(
        frame({
          choices: [{ index: 0, delta: { content: "A".repeat(20_000) } }],
        }),
        true,
      );
      stream.consume(
        frame({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          ...(terminal === undefined ? {} : { meta: { out_tokens: terminal } }),
        }),
        true,
      );
      stream.consume(sse("[DONE]"), false);
      stream.assertComplete();
      const ev = stream.billingEvidence();
      expect(stream.usageConflict).toBeDefined();
      const confirmed = terminal !== undefined && terminal >= 20;
      expect(ev.outputTokenFloor, String(terminal)).toBe(confirmed ? String(terminal) : "20");
      expect(ev.usage?.output_tokens, String(terminal)).toBe(
        confirmed ? String(terminal) : undefined,
      );
      expect(ev.finalOutputUsage, String(terminal)).toBe(confirmed);
    }
  });

  for (const provisional of [1, 11, 12, 13, 500])
    test(
      "Anthropic provisional output " +
        provisional +
        " at message_start does not affect final billing",
      () => {
        const stream = createProviderStream({
          source: "messages",
          target: "messages",
          usageDialect: "anthropic",
          model: "claude-sonnet-4-5",
          overrides: aliasOverrides,
          upstreamStatus: 200,
          includeChatUsage: false,
        });
        stream.consume(
          frame(
            {
              type: "message_start",
              message: {
                id: "msg_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-5",
                content: [],
                usage: { input_tokens: 10, output_tokens: provisional },
              },
              meta: { out_tokens: provisional },
            },
            "message_start",
          ),
          true,
        );
        stream.consume(
          frame(
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
            "content_block_start",
          ),
          true,
        );
        stream.consume(
          frame(
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "hello" },
            },
            "content_block_delta",
          ),
          true,
        );
        stream.consume(
          frame(
            {
              type: "content_block_stop",
              index: 0,
            },
            "content_block_stop",
          ),
          true,
        );
        stream.consume(
          frame(
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 12, cache_read_input_tokens: -1 },
            },
            "message_delta",
          ),
          true,
        );
        stream.consume(frame({ type: "message_stop" }, "message_stop"), true);
        stream.assertComplete();
        const ev = stream.billingEvidence();
        expect(stream.usageConflict).toBeDefined();
        expect(ev.outputTokenFloor).toBe("12");
        expect(ev.usage?.output_tokens).toBe("12");
        expect(ev.finalOutputUsage).toBe(true);
      },
    );

  for (const count of [2, 3, 5])
    test("Responses ignores every stale image count after " + count + " generated images", () => {
      const output = Array.from({ length: count }, (_, i) => ({
        type: "image_generation_call",
        id: "ig_" + (i + 1),
        status: "completed",
        result: String.fromCharCode(65 + i).repeat(2) + "==",
      }));
      for (let reported = 1; reported <= count; reported++) {
        const stream = createProviderStream({
          source: "responses",
          target: "responses",
          usageDialect: "openai",
          model: "gpt-4.1",
          overrides: {
            ...emptyOverrides,
            usage_aliases: [{ source_path: "meta.images", target: "images" }],
          },
          upstreamStatus: 200,
          includeChatUsage: false,
        });
        for (const [i, item] of output.entries())
          stream.consume(
            frame({
              type: "response.output_item.done",
              item,
              ...(i + 1 === reported && reported < count ? { meta: { images: reported } } : {}),
            }),
            true,
          );
        stream.consume(
          frame({
            type: "response.completed",
            ...(reported === count ? { meta: { images: count } } : {}),
            response: {
              id: "resp_img_2",
              status: "completed",
              output,
              usage: { input_tokens: 10, output_tokens: 0, total_tokens: 999 },
            },
          }),
          true,
        );
        stream.assertComplete();
        const evidence = stream.billingEvidence();
        expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
        const stale = reported < count;
        expect(evidence.usage?.images, String(reported)).toBe(stale ? undefined : String(count));
        expect(evidence.usage?.output_tokens, String(reported)).toBe(stale ? undefined : "0");
        expect(evidence.finalOutputUsage, String(reported)).toBe(!stale);
        if (stale) expect(evidence.requiresReportedOutput, String(reported)).toBe(true);
        else expect(evidence.requiresReportedOutput).toBeUndefined();
      }
    });

  for (const final of [1, 5, 19, 20, 21, 5000])
    test(
      "Chat only accepts terminal count " + final + " when it covers the observed floor of 20",
      () => {
        const stream = openChat();
        stream.consume(
          frame({
            choices: [{ index: 0, delta: { content: "A".repeat(20_000) } }],
            usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          }),
          true,
        );
        stream.consume(
          frame({
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 10,
              completion_tokens: final,
              total_tokens: final < 20 ? 10 + final : 9999,
            },
          }),
          true,
        );
        stream.consume(sse("[DONE]"), false);
        stream.assertComplete();
        const evidence = stream.billingEvidence();
        expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
        expect(evidence.outputTokenFloor).toBe(String(Math.max(20, final)));
        expect(evidence.usage?.output_tokens).toBe(final < 20 ? undefined : String(final));
        expect(evidence.finalOutputUsage).toBe(final >= 20);
      },
    );

  for (const candidates of [51, 60, 499, 500, 501, 600])
    test(
      "Gemini retains 500 earlier thoughts when " +
        candidates +
        " candidates arrive without thoughts",
      () => {
        const stream = openGemini();
        stream.consume(
          frame({
            candidates: [{ index: 0, content: { parts: [{ thought: true, text: "plan" }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 50,
              thoughtsTokenCount: 500,
            },
          }),
          true,
        );
        stream.consume(
          frame({
            candidates: [
              { index: 0, content: { parts: [{ text: "answer" }] }, finishReason: "STOP" },
            ],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: candidates,
              totalTokenCount: 100,
            },
          }),
          true,
        );
        stream.assertComplete();
        const evidence = stream.billingEvidence();
        expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
        expect(evidence.usage?.reasoning_tokens).toBe("500");
        expect(evidence.usage?.output_tokens).toBe(String(candidates + 500));
        expect(evidence.outputTokenFloor).toBe(String(candidates + 500));
        expect(evidence.finalOutputUsage).toBe(true);
      },
    );

  test.each(["chat", "responses"] as const)(
    "native %s keeps valid output when corrupt cache details follow a reported write",
    (protocol) => {
      const chat = protocol === "chat";
      for (const invalid of [-1, 1.5, "bad", "1".repeat(39)]) {
        const stream = createProviderStream({
          source: protocol,
          target: protocol,
          usageDialect: "openai",
          model: "gpt-4.1",
          overrides: emptyOverrides,
          upstreamStatus: 200,
          includeChatUsage: chat,
        });
        const details = { cached_tokens: 10, cache_write_tokens: 20 };
        stream.consume(
          frame(
            chat
              ? {
                  choices: [{ index: 0, delta: { content: "hi" } }],
                  usage: { prompt_tokens: 100, prompt_tokens_details: details },
                }
              : {
                  type: "response.output_text.delta",
                  delta: "hi",
                  usage: { input_tokens: 100, input_tokens_details: details },
                },
          ),
          true,
        );
        const corrupt = { cached_tokens: invalid };
        stream.consume(
          frame(
            chat
              ? {
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  usage: { completion_tokens: 50, prompt_tokens_details: corrupt },
                }
              : {
                  type: "response.completed",
                  response: {
                    id: "resp_cache_corrupt",
                    status: "completed",
                    output: [
                      {
                        type: "message",
                        role: "assistant",
                        content: [{ type: "output_text", text: "hi" }],
                      },
                    ],
                    usage: { output_tokens: 50, input_tokens_details: corrupt },
                  },
                },
          ),
          true,
        );
        if (chat) stream.consume(sse("[DONE]"), false);
        stream.assertComplete();
        const evidence = stream.billingEvidence();
        expect(stream.usageConflict?.code, String(invalid)).toBe("invalid_upstream_usage");
        expect(evidence.usage?.output_tokens).toBe("50");
        expect(evidence.finalOutputUsage).toBe(true);
      }
    },
  );

  test.each([1, 20, 50])(
    "Chat native output supersedes an earlier alias of %i tokens even after a conflict",
    (prior) => {
      for (const inline of [true, false]) {
        const stream = openChat(aliasOverrides);
        const alias = { meta: { out_tokens: prior } };
        const conflict = { usage: { prompt_tokens: -1 } };
        stream.consume(
          frame({
            choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
            ...(inline ? { ...alias, ...conflict } : {}),
          }),
          true,
        );
        if (!inline) {
          stream.consume(frame({ choices: [], ...alias }), true);
          stream.consume(frame({ choices: [], ...conflict }), true);
        }
        const final = 2 * prior;
        stream.consume(
          frame({
            choices: inline
              ? []
              : [{ index: 0, delta: { content: "part2" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: final, total_tokens: 10 + final },
          }),
          true,
        );
        stream.consume(sse("[DONE]"), false);
        stream.assertComplete();
        const evidence = stream.billingEvidence();
        expect(stream.usageConflict?.code).toBe("invalid_upstream_usage");
        expect(evidence.usage?.output_tokens).toBe(String(final));
        expect(evidence.outputTokenFloor).toBe(String(final));
        expect(evidence.finalOutputUsage).toBe(true);
      }
    },
  );

  test.each([1, 100, 5000])(
    "Gemini never fabricates final output from %i thoughts without a valid candidate count",
    (count) => {
      for (const usageMetadata of [
        { promptTokenCount: 10, candidatesTokenCount: -1, thoughtsTokenCount: count },
        {
          promptTokenCount: 10,
          thoughtsTokenCount: count,
          promptTokensDetails: [{ modality: "AUDIO", tokenCount: 99 }],
        },
      ]) {
        const s = openGemini();
        s.consume(
          frame({
            candidates: [{ index: 0, content: { parts: [{ thought: true, text: "plan" }] } }],
          }),
          true,
        );
        s.consume(
          frame({
            candidates: [
              {
                index: 0,
                content: { parts: [{ text: "A".repeat(20_000) }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata,
          }),
          true,
        );
        s.assertComplete();
        const ev = s.billingEvidence();
        expect(s.usageConflict).toBeDefined();
        expect(ev.finalOutputUsage).toBe(false);
        expect(ev.usage?.output_tokens).toBeUndefined();
        expect(ev.usage?.reasoning_tokens).toBe(String(count));
        expect(ev.outputTokenFloor).toBe(String(count));
        const unaryRecovered = recoverUsage({ usageMetadata }, "gemini");
        expect(unaryRecovered?.output_tokens).toBeUndefined();
        expect(unaryRecovered?.reasoning_tokens).toBe(String(count));
      }
    },
  );

  test.each([151, 5000, 6001])(
    "Gemini keeps %i prior thoughts in the floor when a continued thought omits metering",
    (prior) => {
      const cont = openGemini();
      cont.consume(
        frame({
          candidates: [{ index: 0, content: { parts: [{ thought: true, text: "t1" }] } }],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 50,
            thoughtsTokenCount: prior,
          },
        }),
        true,
      );
      cont.consume(
        frame({
          candidates: [
            { index: 0, content: { parts: [{ thought: true, text: "t2" }] }, finishReason: "STOP" },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6000, totalTokenCount: 100 },
        }),
        true,
      );
      cont.assertComplete();
      const evCont = cont.billingEvidence();
      expect(cont.usageConflict?.code).toBe("usage_alias_conflict");
      expect(evCont.finalOutputUsage).toBe(false);
      expect(evCont.usage?.output_tokens).toBeUndefined();
      expect(evCont.usage?.reasoning_tokens).toBeUndefined();
      expect(evCont.outputTokenFloor).toBe(String(6000 + prior));

      for (const f1Meta of [
        { promptTokenCount: 10, candidatesTokenCount: -1, thoughtsTokenCount: prior },
        { promptTokenCount: 10, thoughtsTokenCount: prior },
      ]) {
        const reg = openGemini();
        reg.consume(
          frame({
            candidates: [{ index: 0, content: { parts: [{ thought: true, text: "think" }] } }],
            usageMetadata: f1Meta,
          }),
          true,
        );
        reg.consume(
          frame({
            candidates: [{ index: 0, content: { parts: [{ text: "ans" }] }, finishReason: "STOP" }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 50,
              thoughtsTokenCount: 100,
              totalTokenCount: 10,
            },
          }),
          true,
        );
        reg.assertComplete();
        const evReg = reg.billingEvidence();
        expect(reg.usageConflict).toBeDefined();
        expect(evReg.finalOutputUsage).toBe(false);
        expect(evReg.usage?.output_tokens).toBeUndefined();
        expect(evReg.outputTokenFloor).toBe(String(prior));

        const contZero = openGemini();
        contZero.consume(
          frame({
            candidates: [{ index: 0, content: { parts: [{ thought: true, text: "t1" }] } }],
            usageMetadata: f1Meta,
          }),
          true,
        );
        contZero.consume(
          frame({
            candidates: [
              {
                index: 0,
                content: { parts: [{ thought: true, text: "t2" }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 10, totalTokenCount: 1 },
          }),
          true,
        );
        contZero.assertComplete();
        const evContZero = contZero.billingEvidence();
        expect(contZero.usageConflict).toBeDefined();
        expect(evContZero.finalOutputUsage).toBe(false);
        expect(evContZero.outputTokenFloor).toBe(String(prior));
      }
    },
  );
});
