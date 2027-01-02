import { describe, expect, test } from "bun:test";
import { forEachSeed } from "../../../../tests/support/random.ts";
import {
  createProviderRelayStream,
  createProviderStream,
  createStoredResponseStream,
  extractRequestPricingMetrics,
  hasGeneratedResponseOutput,
  isRelaxableStaticProfileError,
  prepareUpstreamRequest,
  validateProtocolRequest,
} from "../index.ts";
import { classifyProviderResponseError } from "../provider/declarative-errors.ts";
import { assertSuccessfulResponse, isProviderFailureResponse } from "../protocol/native/unary.ts";
import { decodeRequest } from "../protocol/convert/request.ts";
import { decodeResponse } from "../protocol/convert/response.ts";
import { removeBlockedSampling } from "../protocol/policy/parameters.ts";
import { defaultReasoningFields } from "../protocol/policy/reasoning.ts";
import { hasNonEmptyValue } from "../protocol/shared/native-payload.ts";
import { extractFinalUsage } from "../protocol/usage/usage.ts";
import { recoverUsage } from "../protocol/usage/recover.ts";
import { blockedPrompt } from "../protocol/wire/finish.ts";
import { parseClientJson } from "../protocol/wire/json.ts";
import type { SSEEvent } from "../protocol/wire/sse.ts";
import type { DeclarativeProviderConfig } from "../provider/config.ts";
import type { MergedProviderOverrides } from "../provider/request-config.ts";
import { compileProviderBinding } from "../binding.ts";
import type { DeclarativeProvider } from "../provider/resolved.ts";

const emptyOverrides: MergedProviderOverrides = {
  extra_headers: {},
  query_params: {},
  request_transforms: [],
  response_transforms: [],
  usage_aliases: [],
  error_rules: [],
};

function sse(data: string, event = "message"): SSEEvent {
  return {
    event,
    data,
    id: "",
    wire: event === "message" ? `data: ${data}\n\n` : `event: ${event}\ndata: ${data}\n\n`,
  };
}

function frame(body: Record<string, unknown>, event?: string): SSEEvent {
  return sse(
    JSON.stringify(body),
    event ?? (typeof body.type === "string" ? body.type : "message"),
  );
}

function makeBinding(
  dialect: "openai_chat" | "anthropic_messages" | "gemini" | "openai_responses",
) {
  const config: DeclarativeProviderConfig = {
    base_dialect: dialect,
    usage_dialect:
      dialect === "anthropic_messages" ? "anthropic" : dialect === "gemini" ? "gemini" : "openai",
    auth: { scheme: "bearer" },
    endpoints: { default: { path: "/v1/test" } },
    model_profiles: {
      "test-model": {
        reasoning:
          dialect === "gemini"
            ? { kind: "level", values: ["low", "high"] }
            : dialect === "anthropic_messages"
              ? { kind: "budget", minimum: 1024, can_disable: true }
              : { kind: "effort", values: ["low", "medium", "high"] },
      },
    },
  };
  const resolved: DeclarativeProvider = {
    name: `test-${dialect}`,
    version: "1",
    config,
  };
  return compileProviderBinding(resolved, {
    baseUrl: "https://upstream.example",
    upstreamModel: "test-model",
    channelAdapterConfig: undefined,
    routeAdapterOverrides: undefined,
    requestPolicy: { conversion_mode: "compat" },
  });
}

const dummySigner = {
  staticHeader: () => ({ name: "authorization", value: "Bearer test", valid: true }),
  sign: async () => {},
};

describe("AI protocol, validation, streaming, and usage boundary hardening", () => {
  test.each(Object.getOwnPropertyNames(Object.prototype))(
    "property: inherited name %s cannot become a Messages block type",
    (type) => {
      expect(() =>
        decodeRequest(
          {
            model: "claude-test",
            max_tokens: 100,
            messages: [{ role: "user", content: [{ type, value: 1 }] }],
          },
          "messages",
        ),
      ).toThrow(expect.objectContaining({ status: 422, code: "conversion_loss" }));
    },
  );
  test.each([[], [{}], true, 5, "config"].map((generationConfig) => ({ generationConfig })))(
    "property: non-object Gemini generationConfig %j fails validation",
    ({ generationConfig }) => {
      expect(() =>
        decodeRequest(
          {
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
            generationConfig,
          },
          "gemini",
        ),
      ).toThrow(expect.objectContaining({ status: 422, code: "conversion_loss" }));
    },
  );

  test("symptom: malformed structural reasoning, dual output caps, and empty thinkingLevel leak into StaticProfileValidationError relaxation", async () => {
    const geminiBinding = makeBinding("gemini");
    for (const badBody of [
      {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: { maxOutputTokens: 100, max_output_tokens: 200 },
      },
      {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: "   " } },
      },
    ]) {
      let caught: unknown;
      try {
        await prepareUpstreamRequest({
          binding: geminiBinding,
          signer: dummySigner,
          operation: "gemini",
          clientBody: badBody,
          isStream: false,
          relaxSameProtocolProfileValidation: true,
          signal: new AbortController().signal,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: 422 });
      expect(isRelaxableStaticProfileError(caught)).toBe(false);
    }

    const msgBinding = makeBinding("anthropic_messages");
    for (const badBody of [
      {
        model: "m",
        max_tokens: 100,
        thinking: [],
        messages: [{ role: "user", content: "hi" }],
      },
      {
        model: "m",
        max_tokens: 100,
        thinking: { type: "enabled", budget_tokens: 100 },
        messages: [{ role: "user", content: "hi" }],
      },
      {
        model: "m",
        max_tokens: 100,
        thinking: { type: "disabled", budget_tokens: 50 },
        messages: [{ role: "user", content: "hi" }],
      },
      {
        model: "m",
        max_tokens: 100,
        output_config: { effort: "  " },
        messages: [{ role: "user", content: "hi" }],
      },
    ]) {
      let caught: unknown;
      try {
        await prepareUpstreamRequest({
          binding: msgBinding,
          signer: dummySigner,
          operation: "messages",
          clientBody: badBody,
          isStream: false,
          relaxSameProtocolProfileValidation: true,
          signal: new AbortController().signal,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: 422 });
      expect(isRelaxableStaticProfileError(caught)).toBe(false);
    }

    for (const badJson of [
      '{"model":"m","max_tokens":9007199254740993,"messages":[{"role":"user","content":"hi"}]}',
      '{"model":"m","max_tokens":100.0000000000000000001,"messages":[{"role":"user","content":"hi"}]}',
    ]) {
      const imprecise = parseClientJson(badJson) as Record<string, unknown>;
      expect(() => validateProtocolRequest("messages", imprecise)).toThrow(
        expect.objectContaining({ status: 400, code: "invalid_request" }),
      );
      expect(() => decodeRequest(imprecise, "chat")).toThrow(
        expect.objectContaining({ status: 422, code: "conversion_loss" }),
      );
    }

    const exactTemp = parseClientJson(
      '{"temperature":1.0000000000000000001,"top_p":null}',
    ) as Record<string, unknown>;
    const dropped = removeBlockedSampling(exactTemp, "chat", {
      parameters: {
        chat: {
          parameter_ranges: { temperature: { minimum: 1, maximum: 1 } },
        },
      },
    });
    expect(dropped).toEqual(["temperature"]);
    expect(exactTemp.temperature).toBeUndefined();

    const defaulted = defaultReasoningFields({ reasoning_effort: null }, "chat");
    expect(defaulted.reasoning_effort).toBe("medium");
  });

  test("property: finish errors and prompt blocks survive spelling, case and surrounding whitespace", () => {
    for (const gap of ["", " ", "\n\t"]) {
      for (const transform of [
        (s: string) => s.toUpperCase(),
        (s: string) => s.toLowerCase(),
        (s: string) => s[0]!.toLowerCase() + s.slice(1).toUpperCase(),
      ]) {
        const token = (value: string) => gap + transform(value) + gap;
        expect(
          isProviderFailureResponse(
            { choices: [{ index: 0, message: {}, finish_reason: token("error") }] },
            "chat",
          ),
        ).toBe(true);
        expect(
          isProviderFailureResponse(
            { candidates: [{ index: 0, finishReason: token("malformed_function_call") }] },
            "gemini",
          ),
        ).toBe(true);
        expect(
          isProviderFailureResponse({ status: token("expired"), output: [] }, "responses"),
        ).toBe(true);

        expect(() =>
          assertSuccessfulResponse(
            { status: token("queued"), output: [] },
            "responses",
            undefined,
            true,
          ),
        ).toThrow(expect.objectContaining({ status: 502, code: "invalid_upstream" }));
        for (const invalid of [123, true, {}, []])
          expect(() =>
            assertSuccessfulResponse({ status: invalid, output: [] }, "responses", undefined, true),
          ).toThrow(expect.objectContaining({ status: 502, code: "invalid_upstream" }));
        expect(() =>
          assertSuccessfulResponse({ status: "   ", output: [] }, "responses", undefined, true),
        ).toThrow(expect.objectContaining({ status: 502, code: "invalid_upstream" }));

        for (const key of ["promptFeedback", "prompt_feedback"])
          for (const field of ["blockReason", "block_reason"]) {
            expect(blockedPrompt({ [key]: { [field]: token("safety") } })).toBe(true);
            expect(blockedPrompt({ [key]: { [field]: token("block_reason_unspecified") } })).toBe(
              false,
            );
          }

        expect(() =>
          assertSuccessfulResponse(
            {
              prompt_feedback: { block_reason: "SAFETY" },
              error: { message: "quota exceeded" },
            },
            "gemini",
            undefined,
            true,
          ),
        ).toThrow(expect.objectContaining({ status: 502, code: "provider_failed" }));

        const expStream = createProviderStream({
          source: "responses",
          target: "responses",
          usageDialect: "openai",
          model: "m",
          overrides: emptyOverrides,
          upstreamStatus: 200,
          includeChatUsage: false,
        });
        expect(() =>
          expStream.consume(
            frame({ type: "response.completed", response: { id: "r1", status: token("expired") } }),
            false,
          ),
        ).toThrow(expect.objectContaining({ status: 502, code: "provider_stream_error" }));
      }
    }
  });

  test("symptom: hasGeneratedResponseOutput, classifyProviderResponseError, and createStoredResponseStream miss valid outputs or misclassify shapes", async () => {
    expect(
      hasGeneratedResponseOutput(
        {
          choices: [
            {
              message: {
                role: "assistant",
                images: [{ image_url: { url: "data:image/png;base64,AA==" } }],
              },
            },
          ],
        },
        "chat",
      ),
    ).toBe(true);
    expect(
      hasGeneratedResponseOutput(
        { choices: [{ message: { role: "assistant", reasoning: "thought" } }] },
        "chat",
        ["reasoning_content"],
      ),
    ).toBe(true);
    expect(
      hasGeneratedResponseOutput(
        {
          choices: [{ message: { role: "assistant", content: null, vendor_ext: { ok: true } } }],
        },
        "chat",
      ),
    ).toBe(true);
    expect(
      hasGeneratedResponseOutput(
        {
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                thinking_blocks: [{ type: "redacted_thinking", data: "opaque==" }],
              },
            },
          ],
        },
        "chat",
      ),
    ).toBe(true);
    expect(
      hasGeneratedResponseOutput(
        {
          content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { q: "x" } }],
        },
        "messages",
      ),
    ).toBe(true);
    expect(
      hasGeneratedResponseOutput(
        {
          output: [
            {
              type: "code_interpreter_call",
              id: "c1",
              status: "completed",
              outputs: [{ type: "logs", logs: "42" }],
            },
          ],
        },
        "responses",
      ),
    ).toBe(true);
    expect(
      hasGeneratedResponseOutput(
        { content: [{ type: "redacted_thinking", data: "opaque==" }] },
        "messages",
      ),
    ).toBe(true);
    expect(
      hasGeneratedResponseOutput(
        {
          candidates: [
            { content: { parts: [{ executable_code: { language: "PYTHON", code: "1+1" } }] } },
          ],
        },
        "gemini",
      ),
    ).toBe(true);
    const decodedSnake = decodeResponse(
      {
        candidates: [
          {
            content: {
              parts: [{ function_call: { name: "lookup", args: { q: "x" } } }],
            },
            finishReason: "STOP",
          },
        ],
      },
      "gemini",
      "gemini",
    );
    expect(decodedSnake.parts.some((p) => p.type === "call" && p.name === "lookup")).toBe(true);

    expect(classifyProviderResponseError(200, { error: "insufficient_quota" })).toEqual({
      retry_kind: "quota_depleted",
    });
    expect(classifyProviderResponseError(200, { error: "invalid_api_key" })).toEqual({
      retry_kind: "auth_error",
    });
    expect(
      classifyProviderResponseError(200, {
        type: "response.failed",
        response: { error: {} },
        message: "credit balance is too low",
      }),
    ).toEqual({ retry_kind: "quota_depleted" });

    let savedId = "";
    const identity = {
      id: "resp_01960000000070008000000000000002",
      previousResponseId: null,
      conversationId: null,
      background: false,
      store: true,
    };
    const ssePayload =
      'event: message\ndata: {"response":[1,2,3]}\n\n' +
      'event: response.completed\ndata: {"response":{"id":"up_1","status":"completed","output":[]}}\n\n';
    const outText = await new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(ssePayload));
          c.close();
        },
      }).pipeThrough(
        createStoredResponseStream(identity, async (resp) => {
          savedId = String(resp.id);
          return true;
        }),
      ),
    ).text();
    expect(outText).toContain('"response":[1,2,3]');
    expect(savedId).toBe(identity.id);
  });

  test("video pricing cannot hide a malformed or conflicting duration behind a valid alias", () => {
    for (const value of [1, 7.5, 10]) {
      for (const valid of [
        { seconds: value },
        { duration: String(value) },
        { seconds: String(value), duration: value },
      ])
        expect(extractRequestPricingMetrics("videos", valid).seconds).toBe(String(value));
      for (const other of ["", 0, -1, "1s", value / 2]) {
        for (const body of [
          { seconds: other, duration: value },
          { seconds: value, duration: other },
        ]) {
          expect(() => extractRequestPricingMetrics("videos", body), JSON.stringify(body)).toThrow(
            expect.objectContaining({ status: 400, code: "invalid_request" }),
          );
        }
      }
    }
  });

  test("symptom: stream native payload, nested reasoning path, NaN values, and conflict recovery output floor allow zero/regressed billing", async () => {
    expect(hasNonEmptyValue(Number.NaN)).toBe(false);
    expect(hasNonEmptyValue(Number.POSITIVE_INFINITY)).toBe(false);
    expect(hasNonEmptyValue(0)).toBe(true);

    const nestedChat = createProviderStream({
      source: "chat",
      target: "chat",
      usageDialect: "openai",
      model: "m",
      overrides: { ...emptyOverrides, chatReasoningPath: ["vendor", "thought"] },
      upstreamStatus: 200,
      includeChatUsage: false,
    });
    const siblingFrame = nestedChat.consume(
      frame({ choices: [{ index: 0, delta: { vendor: { thought: "", extra: "payload" } } }] }),
      false,
    );
    expect(siblingFrame.hasTargetContent).toBe(true);

    const msgRedacted = createProviderStream({
      source: "messages",
      target: "messages",
      usageDialect: "anthropic",
      model: "m",
      overrides: emptyOverrides,
      upstreamStatus: 200,
      includeChatUsage: false,
    });
    expect(
      msgRedacted.consume(
        frame({
          type: "content_block_start",
          index: 0,
          content_block: { type: "redacted_thinking", data: "secret==" },
        }),
        false,
      ).hasTargetContent,
    ).toBe(true);

    await forEachSeed(30, (random) => {
      const high = random.int(100, 10_000);
      const low = random.int(1, high - 1);
      const stream = createProviderStream({
        source: "chat",
        target: "chat",
        usageDialect: "openai",
        model: "m",
        overrides: emptyOverrides,
        upstreamStatus: 200,
        includeChatUsage: true,
      });
      stream.consume(frame({ choices: [{ index: 0, delta: { content: "hello" } }] }), false);
      stream.consume(
        frame({
          choices: [{ index: 0, delta: { content: " world" } }],
          usage: { prompt_tokens: 20, completion_tokens: high, total_tokens: 20 + high },
        }),
        false,
      );
      stream.consume(
        frame({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: low, total_tokens: 20 + low },
        }),
        false,
      );
      stream.consume(sse("[DONE]"), false);
      const evidence = stream.billingEvidence();
      expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
      expect(BigInt(evidence.outputTokenFloor ?? "0")).toBeGreaterThanOrEqual(BigInt(high));
      if (evidence.usage?.output_tokens !== undefined) {
        expect(BigInt(evidence.usage.output_tokens)).toBeGreaterThanOrEqual(BigInt(high));
      }
    });

    const recovered = recoverUsage(
      { usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } },
      "openai",
      { input_tokens: "10", output_tokens: "500" },
    );
    expect(recovered?.output_tokens).toBe("500");

    const limit = 10n ** 38n - 1n;
    for (const part of [1n, 2n, 10n ** 19n, limit / 2n]) {
      const max38 = String(limit + 1n - part);
      const fitting = String(limit - part);
      const sum = extractFinalUsage(
        { usageMetadata: { promptTokenCount: fitting, toolUsePromptTokenCount: String(part) } },
        "gemini",
      );
      expect(sum?.input_tokens).toBe(String(limit));
      expect(() =>
        extractFinalUsage(
          { usageMetadata: { promptTokenCount: max38, toolUsePromptTokenCount: String(part) } },
          "gemini",
        ),
      ).toThrow(expect.objectContaining({ status: 502, code: "invalid_upstream_usage" }));
      expect(() =>
        extractFinalUsage(
          {
            usageMetadata: {
              promptTokenCount: "1",
              candidatesTokenCount: max38,
              thoughtsTokenCount: String(part),
            },
          },
          "gemini",
        ),
      ).toThrow(expect.objectContaining({ status: 502, code: "invalid_upstream_usage" }));
    }

    const emptyRelay = createProviderRelayStream("completions", "openai", emptyOverrides, 200);
    emptyRelay.observe(sse("[DONE]"));
    expect(() => emptyRelay.assertComplete()).toThrow(
      expect.objectContaining({ status: 502, code: "stream_interrupted" }),
    );

    const imgRespStream = createProviderStream({
      source: "responses",
      target: "responses",
      usageDialect: "openai",
      model: "m",
      overrides: {
        ...emptyOverrides,
        usage_aliases: [{ source_path: "meta.images", target: "images" }],
      },
      upstreamStatus: 200,
      includeChatUsage: false,
    });
    imgRespStream.consume(
      frame({
        type: "response.output_item.done",
        item: { type: "image_generation_call", id: "ig_1", status: "completed", result: "AA==" },
      }),
      false,
    );
    imgRespStream.consume(
      frame({
        type: "response.completed",
        response: {
          id: "r_img_ok",
          status: "completed",
          output: [
            { type: "image_generation_call", id: "ig_1", status: "completed", result: "AA==" },
          ],
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            total_tokens: 10,
          },
        },
        meta: { images: 1 },
      }),
      false,
    );
    const imgRespEvidence = imgRespStream.billingEvidence();
    expect(imgRespStream.usageConflict).toBeUndefined();
    expect(imgRespEvidence.finalOutputUsage).toBe(true);
    expect(imgRespEvidence.usage?.images).toBe("1");

    const conflictThenDelta = createProviderStream({
      source: "chat",
      target: "chat",
      usageDialect: "openai",
      model: "m",
      overrides: emptyOverrides,
      upstreamStatus: 200,
      includeChatUsage: true,
    });
    conflictThenDelta.consume(
      frame({
        choices: [{ index: 0, delta: { content: "hi" } }],
        usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 999 },
      }),
      false,
    );
    conflictThenDelta.consume(
      frame({ choices: [{ index: 0, delta: { content: " more" } }] }),
      false,
    );
    conflictThenDelta.consume(
      frame({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
      false,
    );
    conflictThenDelta.consume(sse("[DONE]"), false);
    const ev1a = conflictThenDelta.billingEvidence();
    expect(BigInt(ev1a.outputTokenFloor ?? "0")).toBeGreaterThanOrEqual(100n);
    expect(ev1a.usage?.output_tokens).toBeUndefined();
    expect(ev1a.finalOutputUsage).toBe(false);

    const aliasPostConflict = createProviderStream({
      source: "chat",
      target: "chat",
      usageDialect: "openai",
      model: "m",
      overrides: {
        ...emptyOverrides,
        usage_aliases: [{ source_path: "meta.out_tokens", target: "output_tokens" }],
      },
      upstreamStatus: 200,
      includeChatUsage: true,
    });
    aliasPostConflict.consume(
      frame({
        choices: [{ index: 0, delta: { content: "hi" } }],
        usage: { prompt_tokens: -1 },
        meta: { out_tokens: 200 },
      }),
      false,
    );
    aliasPostConflict.consume(
      frame({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        meta: { out_tokens: 5 },
      }),
      false,
    );
    aliasPostConflict.consume(sse("[DONE]"), false);
    const ev1cd = aliasPostConflict.billingEvidence();
    expect(BigInt(ev1cd.outputTokenFloor ?? "0")).toBeGreaterThanOrEqual(200n);
    expect(ev1cd.usage?.output_tokens).toBeUndefined();
    expect(ev1cd.finalOutputUsage).toBe(false);
  });
});
