import { describe, expect, test } from "bun:test";
import { createProviderStream } from "../index.ts";
import { recoverUsage } from "../protocol/usage/recover.ts";
import type { MergedProviderOverrides } from "../provider/request-config.ts";
import type { SSEEvent } from "../protocol/wire/sse.ts";

const emptyOverrides: MergedProviderOverrides = {
  extra_headers: {},
  query_params: {},
  request_transforms: [],
  response_transforms: [],
  usage_aliases: [],
  error_rules: [],
};

const sse = (data: string, event = "message"): SSEEvent => ({
  event,
  data,
  id: "",
  wire: event === "message" ? `data: ${data}\n\n` : `event: ${event}\ndata: ${data}\n\n`,
});

const frame = (body: Record<string, unknown>, event = "message") =>
  sse(JSON.stringify(body), event);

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

describe("Stream usage conflict recovery properties", () => {
  test("symptom: Gemini terminal conflict never double-counts thoughtsTokenCount in outputTokenFloor or output_tokens", () => {
    for (const [candidates, thoughts] of [
      [50, 100],
      [1, 500],
      [250, 250],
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

    const inclusive = openGemini();
    inclusive.consume(
      frame({
        candidates: [{ index: 0, content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 150,
          thoughtsTokenCount: 100,
          totalTokenCount: 160,
          promptTokensDetails: [{ modality: "AUDIO", tokenCount: 99 }],
        },
      }),
      true,
    );
    inclusive.assertComplete();
    const evInc = inclusive.billingEvidence();
    expect(inclusive.usageConflict?.code).toBe("usage_alias_conflict");
    expect(evInc.outputTokenFloor).toBe("150");
    expect(evInc.usage?.output_tokens).toBe("150");
    expect(evInc.usage?.reasoning_tokens).toBe("100");
    expect(evInc.finalOutputUsage).toBe(true);
  });

  test("symptom: Gemini regression with thoughts keeps frame 1 total output floor and never settles regressed count as final", () => {
    const stream = openGemini();
    stream.consume(
      frame({
        candidates: [{ index: 0, content: { parts: [{ text: "part 1" }] } }],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 50,
          thoughtsTokenCount: 100,
          totalTokenCount: 160,
        },
      }),
      true,
    );
    stream.consume(
      frame({
        candidates: [{ index: 0, content: { parts: [{ text: " part 2" }] }, finishReason: "STOP" }],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 40,
          thoughtsTokenCount: 100,
          totalTokenCount: 150,
        },
      }),
      true,
    );
    stream.assertComplete();
    const ev = stream.billingEvidence();
    expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
    expect(ev.outputTokenFloor).toBe("150");
    expect(ev.usage?.output_tokens).toBeUndefined();
    expect(ev.finalOutputUsage).toBe(false);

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
          candidatesTokenCount: 5,
          totalTokenCount: 5,
        },
      }),
      true,
    );
    missingThoughts.assertComplete();
    const evThought = missingThoughts.billingEvidence();
    expect(missingThoughts.usageConflict?.code).toBe("usage_alias_conflict");
    expect(evThought.outputTokenFloor).toBe("5");
    expect(evThought.usage?.output_tokens).toBeUndefined();
    expect(evThought.finalOutputUsage).toBe(false);
  });

  test("symptom: aliased output followed by streaming output clears finality on replace boundary and never masks large delivery", () => {
    const aliasOverrides: MergedProviderOverrides = {
      ...emptyOverrides,
      usage_aliases: [{ source_path: "meta.out_tokens", target: "output_tokens" }],
    };

    for (const terminalMeta of [undefined, { out_tokens: 5 }] as const) {
      const stream = createProviderStream({
        source: "chat",
        target: "chat",
        usageDialect: "openai",
        model: "m",
        overrides: aliasOverrides,
        upstreamStatus: 200,
        includeChatUsage: true,
      });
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
          ...(terminalMeta ? { meta: terminalMeta } : {}),
        }),
        true,
      );
      stream.consume(sse("[DONE]"), false);
      stream.assertComplete();
      const ev = stream.billingEvidence();
      expect(stream.usageConflict).toBeDefined();
      expect(ev.outputTokenFloor).toBe("20");
      expect(ev.usage?.output_tokens).toBeUndefined();
      expect(ev.finalOutputUsage).toBe(false);
    }

    const confirmed = createProviderStream({
      source: "chat",
      target: "chat",
      usageDialect: "openai",
      model: "m",
      overrides: aliasOverrides,
      upstreamStatus: 200,
      includeChatUsage: true,
    });
    confirmed.consume(
      frame({
        choices: [{ index: 0, delta: { content: "hi" } }],
        usage: { prompt_tokens: -1 },
        meta: { out_tokens: 20 },
      }),
      true,
    );
    confirmed.consume(
      frame({
        choices: [{ index: 0, delta: { content: "A".repeat(20_000) } }],
      }),
      true,
    );
    confirmed.consume(
      frame({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        meta: { out_tokens: 5100 },
      }),
      true,
    );
    confirmed.consume(sse("[DONE]"), false);
    confirmed.assertComplete();
    const evConfirmed = confirmed.billingEvidence();
    expect(evConfirmed.outputTokenFloor).toBe("5100");
    expect(evConfirmed.usage?.output_tokens).toBe("5100");
    expect(evConfirmed.finalOutputUsage).toBe(true);
  });

  test("symptom: Anthropic message_start ignored alias output never pollutes floor during message_delta conflict", () => {
    const stream = createProviderStream({
      source: "messages",
      target: "messages",
      usageDialect: "anthropic",
      model: "claude-sonnet-4-5",
      overrides: {
        ...emptyOverrides,
        usage_aliases: [{ source_path: "meta.out_tokens", target: "output_tokens" }],
      },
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
            usage: { input_tokens: 10, output_tokens: 500 },
          },
          meta: { out_tokens: 500 },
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
  });

  test("symptom: Responses second image clears prior aliased image count during conflict recovery", () => {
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
    stream.consume(
      frame({
        type: "response.output_item.done",
        item: { type: "image_generation_call", id: "ig_1", status: "completed", result: "AA==" },
        meta: { images: 1 },
      }),
      true,
    );
    stream.consume(
      frame({
        type: "response.output_item.done",
        item: { type: "image_generation_call", id: "ig_2", status: "completed", result: "BB==" },
      }),
      true,
    );
    stream.consume(
      frame({
        type: "response.completed",
        response: {
          id: "resp_img_2",
          status: "completed",
          output: [
            { type: "image_generation_call", id: "ig_1", status: "completed", result: "AA==" },
            { type: "image_generation_call", id: "ig_2", status: "completed", result: "BB==" },
          ],
          usage: { input_tokens: 10, output_tokens: 0, total_tokens: 999 },
        },
      }),
      true,
    );
    stream.assertComplete();
    const ev = stream.billingEvidence();
    expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
    expect(ev.usage?.images).toBeUndefined();
    expect(ev.usage?.output_tokens).toBeUndefined();
    expect(ev.finalOutputUsage).toBe(false);
    expect(ev.requiresReportedOutput).toBe(true);
  });

  test("symptom: Chat mid-stream low usage followed by regressed terminal usage leaves finalOutputUsage false so delivered tokens govern billing", () => {
    const regressed = createProviderStream({
      source: "chat",
      target: "chat",
      usageDialect: "openai",
      model: "m",
      overrides: emptyOverrides,
      upstreamStatus: 200,
      includeChatUsage: true,
    });
    regressed.consume(
      frame({
        choices: [{ index: 0, delta: { content: "A".repeat(20_000) } }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      }),
      true,
    );
    regressed.consume(
      frame({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
      true,
    );
    regressed.consume(sse("[DONE]"), false);
    regressed.assertComplete();
    const evRegressed = regressed.billingEvidence();
    expect(regressed.usageConflict?.code).toBe("usage_alias_conflict");
    expect(evRegressed.outputTokenFloor).toBe("20");
    expect(evRegressed.usage?.output_tokens).toBeUndefined();
    expect(evRegressed.finalOutputUsage).toBe(false);

    const nonRegressed = createProviderStream({
      source: "chat",
      target: "chat",
      usageDialect: "openai",
      model: "m",
      overrides: emptyOverrides,
      upstreamStatus: 200,
      includeChatUsage: true,
    });
    nonRegressed.consume(
      frame({
        choices: [{ index: 0, delta: { content: "A".repeat(20_000) } }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      }),
      true,
    );
    nonRegressed.consume(
      frame({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5000, total_tokens: 9999 },
      }),
      true,
    );
    nonRegressed.consume(sse("[DONE]"), false);
    nonRegressed.assertComplete();
    const evNonRegressed = nonRegressed.billingEvidence();
    expect(nonRegressed.usageConflict?.code).toBe("usage_alias_conflict");
    expect(evNonRegressed.outputTokenFloor).toBe("5000");
    expect(evNonRegressed.usage?.output_tokens).toBe("5000");
    expect(evNonRegressed.finalOutputUsage).toBe(true);
  });

  test("symptom: Gemini multi-frame conflict omitting thoughtsTokenCount preserves prior thoughts and readComponentTotals settles pending thoughts", () => {
    const grew = openGemini();
    grew.consume(
      frame({
        candidates: [{ index: 0, content: { parts: [{ thought: true, text: "plan" }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 50, thoughtsTokenCount: 500 },
      }),
      true,
    );
    grew.consume(
      frame({
        candidates: [{ index: 0, content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 600, totalTokenCount: 100 },
      }),
      true,
    );
    grew.assertComplete();
    const evGrew = grew.billingEvidence();
    expect(grew.usageConflict?.code).toBe("usage_alias_conflict");
    expect(evGrew.usage?.reasoning_tokens).toBe("500");
    expect(evGrew.usage?.output_tokens).toBe("1100");
    expect(evGrew.outputTokenFloor).toBe("1100");
    expect(evGrew.finalOutputUsage).toBe(true);

    const smallAdvance = openGemini();
    smallAdvance.consume(
      frame({
        candidates: [{ index: 0, content: { parts: [{ thought: true, text: "plan" }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 50, thoughtsTokenCount: 500 },
      }),
      true,
    );
    smallAdvance.consume(
      frame({
        candidates: [{ index: 0, content: { parts: [{ text: "more" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 60, totalTokenCount: 100 },
      }),
      true,
    );
    smallAdvance.assertComplete();
    const evSmall = smallAdvance.billingEvidence();
    expect(smallAdvance.usageConflict?.code).toBe("usage_alias_conflict");
    expect(evSmall.usage?.reasoning_tokens).toBe("500");
    expect(evSmall.usage?.output_tokens).toBe("560");
    expect(evSmall.outputTokenFloor).toBe("560");
    expect(evSmall.finalOutputUsage).toBe(true);

    const pendingSettled = openGemini();
    pendingSettled.consume(
      frame({
        candidates: [{ index: 0, content: { parts: [{ thought: true, text: "thinking" }] } }],
      }),
      true,
    );
    pendingSettled.consume(
      frame({
        candidates: [{ index: 0, content: { parts: [{ text: "done" }] }, finishReason: "STOP" }],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 150,
          thoughtsTokenCount: 100,
          totalTokenCount: 160,
          promptTokensDetails: [{ modality: "AUDIO", tokenCount: 99 }],
        },
      }),
      true,
    );
    pendingSettled.assertComplete();
    const evPending = pendingSettled.billingEvidence();
    expect(pendingSettled.usageConflict?.code).toBe("usage_alias_conflict");
    expect(evPending.usage?.reasoning_tokens).toBe("100");
    expect(evPending.usage?.output_tokens).toBe("150");
    expect(evPending.outputTokenFloor).toBe("150");
    expect(evPending.finalOutputUsage).toBe(true);
  });

  test("symptom: same-protocol OpenAI Chat and Responses with prior cache_write_tokens survive corrupt usage details without throwing in NativeRelay", () => {
    const chat = createProviderStream({
      source: "chat",
      target: "chat",
      usageDialect: "openai",
      model: "gpt-4.1",
      overrides: emptyOverrides,
      upstreamStatus: 200,
      includeChatUsage: true,
    });
    chat.consume(
      frame({
        choices: [{ index: 0, delta: { content: "hi" } }],
        usage: {
          prompt_tokens: 100,
          prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 20 },
        },
      }),
      true,
    );
    expect(() =>
      chat.consume(
        frame({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { completion_tokens: 50, prompt_tokens_details: { cached_tokens: -1 } },
        }),
        true,
      ),
    ).not.toThrow();
    chat.consume(sse("[DONE]"), false);
    chat.assertComplete();
    const evChat = chat.billingEvidence();
    expect(chat.usageConflict?.code).toBe("invalid_upstream_usage");
    expect(evChat.usage?.output_tokens).toBe("50");
    expect(evChat.finalOutputUsage).toBe(true);

    const resp = createProviderStream({
      source: "responses",
      target: "responses",
      usageDialect: "openai",
      model: "gpt-4.1",
      overrides: emptyOverrides,
      upstreamStatus: 200,
      includeChatUsage: false,
    });
    resp.consume(
      frame({
        type: "response.output_text.delta",
        delta: "hi",
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 10, cache_write_tokens: 20 },
        },
      }),
      true,
    );
    expect(() =>
      resp.consume(
        frame({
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
            usage: { output_tokens: 50, input_tokens_details: { cached_tokens: -1 } },
          },
        }),
        true,
      ),
    ).not.toThrow();
    resp.assertComplete();
    const evResp = resp.billingEvidence();
    expect(resp.usageConflict?.code).toBe("invalid_upstream_usage");
    expect(evResp.usage?.output_tokens).toBe("50");
    expect(evResp.finalOutputUsage).toBe(true);
  });

  test("symptom: conflict-mode explicit native usage overrides earlier inline alias and stale pre-conflict explicit alias does not block DONE", () => {
    const aliasOverrides: MergedProviderOverrides = {
      ...emptyOverrides,
      usage_aliases: [{ source_path: "meta.out_tokens", target: "output_tokens" }],
    };

    const nativeExplicitWins = createProviderStream({
      source: "chat",
      target: "chat",
      usageDialect: "openai",
      model: "m",
      overrides: aliasOverrides,
      upstreamStatus: 200,
      includeChatUsage: true,
    });
    nativeExplicitWins.consume(
      frame({
        choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
        usage: { prompt_tokens: -1 },
        meta: { out_tokens: 50 },
      }),
      true,
    );
    nativeExplicitWins.consume(
      frame({
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 110 },
      }),
      true,
    );
    nativeExplicitWins.consume(sse("[DONE]"), false);
    nativeExplicitWins.assertComplete();
    const evNative = nativeExplicitWins.billingEvidence();
    expect(evNative.usage?.output_tokens).toBe("100");
    expect(evNative.outputTokenFloor).toBe("100");
    expect(evNative.finalOutputUsage).toBe(true);

    const staleExplicitCleared = createProviderStream({
      source: "chat",
      target: "chat",
      usageDialect: "openai",
      model: "m",
      overrides: aliasOverrides,
      upstreamStatus: 200,
      includeChatUsage: true,
    });
    staleExplicitCleared.consume(
      frame({
        choices: [{ index: 0, delta: { content: "part1" }, finish_reason: "stop" }],
      }),
      true,
    );
    staleExplicitCleared.consume(
      frame({
        choices: [],
        meta: { out_tokens: 20 },
      }),
      true,
    );
    staleExplicitCleared.consume(
      frame({
        choices: [],
        usage: { prompt_tokens: -1 },
      }),
      true,
    );
    staleExplicitCleared.consume(
      frame({
        choices: [{ index: 0, delta: { content: "part2" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 40, total_tokens: 50 },
      }),
      true,
    );
    staleExplicitCleared.consume(sse("[DONE]"), false);
    staleExplicitCleared.assertComplete();
    const evStale = staleExplicitCleared.billingEvidence();
    expect(staleExplicitCleared.usageConflict?.code).toBe("invalid_upstream_usage");
    expect(evStale.usage?.output_tokens).toBe("40");
    expect(evStale.outputTokenFloor).toBe("40");
    expect(evStale.finalOutputUsage).toBe(true);
  });

  test("symptom: missing or invalid candidatesTokenCount never fabricates output_tokens from thoughtsTokenCount and continued thought preserves prior reasoning floor", () => {
    for (const usageMetadata of [
      { promptTokenCount: 10, candidatesTokenCount: -1, thoughtsTokenCount: 100 },
      {
        promptTokenCount: 10,
        thoughtsTokenCount: 100,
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
      expect(ev.usage?.reasoning_tokens).toBe("100");
      expect(ev.outputTokenFloor).toBe("100");
      const unaryRecovered = recoverUsage({ usageMetadata }, "gemini");
      expect(unaryRecovered?.output_tokens).toBeUndefined();
      expect(unaryRecovered?.reasoning_tokens).toBe("100");
    }

    const cont = openGemini();
    cont.consume(
      frame({
        candidates: [{ index: 0, content: { parts: [{ thought: true, text: "t1" }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 50, thoughtsTokenCount: 5000 },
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
    expect(evCont.outputTokenFloor).toBe("11000");

    for (const f1Meta of [
      { promptTokenCount: 10, candidatesTokenCount: -1, thoughtsTokenCount: 5000 },
      { promptTokenCount: 10, thoughtsTokenCount: 5000 },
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
      expect(evReg.outputTokenFloor).toBe("5000");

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
            { index: 0, content: { parts: [{ thought: true, text: "t2" }] }, finishReason: "STOP" },
          ],
          usageMetadata: { promptTokenCount: 10, totalTokenCount: 1 },
        }),
        true,
      );
      contZero.assertComplete();
      const evContZero = contZero.billingEvidence();
      expect(contZero.usageConflict).toBeDefined();
      expect(evContZero.finalOutputUsage).toBe(false);
      expect(evContZero.outputTokenFloor).toBe("5000");
    }
  });
});
