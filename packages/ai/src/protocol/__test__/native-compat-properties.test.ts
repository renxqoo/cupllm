import { describe, expect, test } from "bun:test";
import { forEachSeed } from "../../../../../tests/support/random.ts";
import { createProviderStream } from "../../provider/stream.ts";
import type { MergedProviderOverrides } from "../../provider/request-config.ts";
import { chatFinishes } from "../chat/finish.ts";
import { geminiFinishes } from "../gemini/finish.ts";
import { assertSuccessfulResponse, isProviderFailureResponse } from "../native/unary.ts";
import { storeUnaryResponse } from "../responses/stored.ts";
import type { SSEEvent } from "../wire/sse.ts";
import type { Protocol, UsageDialect } from "../../values/vocabulary.ts";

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

function openSameProtocol(protocol: Protocol, usageDialect?: UsageDialect) {
  return createProviderStream({
    source: protocol,
    target: protocol,
    usageDialect:
      usageDialect ??
      (protocol === "messages" ? "anthropic" : protocol === "gemini" ? "gemini" : "openai"),
    model: "test-model",
    overrides: emptyOverrides,
    upstreamStatus: 200,
    includeChatUsage: false,
  });
}

describe("Same-protocol native unary and stream compatibility properties", () => {
  test("property: every failure finish reason on empty Chat or Gemini answer always throws 502 provider_failed", () => {
    for (const sameProtocol of [false, true]) {
      for (const reason of chatFinishes.failures) {
        for (const message of [{}, { role: "assistant", content: null }]) {
          const body = { id: "c_fail", choices: [{ index: 0, message, finish_reason: reason }] };
          expect(isProviderFailureResponse(body, "chat")).toBe(true);
          expect(() => assertSuccessfulResponse(body, "chat", undefined, sameProtocol)).toThrow(
            /Provider response failed/,
          );
        }
      }
      for (const reason of geminiFinishes.failures) {
        const body = { candidates: [{ index: 0, finishReason: reason }] };
        expect(isProviderFailureResponse(body, "gemini")).toBe(true);
        expect(() => assertSuccessfulResponse(body, "gemini", undefined, sameProtocol)).toThrow(
          /Provider response failed/,
        );
      }
    }
  });

  test("property: Chat finish-only choices accept non-failure strings in sameProtocol and reject non-string truthy values", () => {
    for (const valid of ["stop", "length", "content_filter", "vendor_custom_stop"]) {
      const body = { id: "c_ok", choices: [{ index: 0, message: {}, finish_reason: valid }] };
      expect(() => assertSuccessfulResponse(body, "chat", undefined, true)).not.toThrow();
      expect(() => assertSuccessfulResponse(body, "chat", undefined, false)).toThrow(
        /Missing chat completion data/,
      );
    }
    for (const invalid of [true, 1, {}, [], "   ", ""]) {
      const body = { id: "c_bad", choices: [{ index: 0, message: {}, finish_reason: invalid }] };
      expect(() => assertSuccessfulResponse(body, "chat", undefined, true)).toThrow(
        /Missing chat completion data/,
      );
    }
  });

  test("property: Responses failure and pending statuses are rejected while unknown non-error extension statuses stay same-protocol only and are never saved as completed", async () => {
    for (const sameProtocol of [false, true]) {
      for (const status of ["failed", "cancelled", "expired"]) {
        const body = { id: "r_fail", status, output: [] };
        expect(isProviderFailureResponse(body, "responses")).toBe(true);
        expect(() => assertSuccessfulResponse(body, "responses", undefined, sameProtocol)).toThrow(
          /Provider response failed/,
        );
      }
      for (const status of ["queued", "in_progress"]) {
        const body = { id: "r_wait", status, output: [] };
        expect(() => assertSuccessfulResponse(body, "responses", undefined, sameProtocol)).toThrow(
          /not completed/,
        );
      }
    }

    for (const status of ["requires_action", "awaiting_approval", "vendor_paused"]) {
      const body = { id: "r_ext", status, output: [] };
      expect(() => assertSuccessfulResponse(body, "responses", undefined, true)).not.toThrow();
      expect(() => assertSuccessfulResponse(body, "responses", undefined, false)).toThrow(
        /not completed/,
      );
      const saved = await storeUnaryResponse(
        body,
        {
          id: "resp_01960000000070008000000000000001",
          previousResponseId: null,
          conversationId: null,
          background: false,
          store: true,
        },
        async (stored) =>
          stored.status === undefined ||
          stored.status === "completed" ||
          stored.status === "incomplete",
      );
      expect(saved.status).toBe(status);
      expect(saved.store).toBe(false);
    }
  });

  test("property: free MCP items, server tool blocks, and metadata-only deltas never flip hasTargetOutput across all 4 protocols", () => {
    const chat = openSameProtocol("chat");
    for (const delta of [
      { role: "assistant" },
      { role: "assistant", obfuscation: "pad" },
      { role: "assistant", index: 0 },
      { content: "" },
    ]) {
      expect(chat.consume(frame({ choices: [{ index: 0, delta }] }), false).hasTargetContent).toBe(
        false,
      );
    }
    expect(chat.hasTargetOutput).toBe(false);

    const messages = openSameProtocol("messages");
    for (const block of [
      { type: "text", text: "" },
      { type: "web_fetch_tool_result", tool_use_id: "srv_1", content: { ok: true } },
      { type: "tool_search_tool_result", tool_use_id: "srv_2", content: { results: [] } },
      { type: "container_upload", file_id: "file_1" },
    ]) {
      expect(
        messages.consume(
          frame({ type: "content_block_start", index: 0, content_block: block }),
          false,
        ).hasTargetContent,
      ).toBe(false);
    }
    expect(messages.hasTargetOutput).toBe(false);

    const responses = openSameProtocol("responses");
    for (const item of [
      { id: "mcpl_1", type: "mcp_list_tools", server_label: "docs", tools: [{ name: "read" }] },
      {
        id: "mcpa_1",
        type: "mcp_approval_request",
        server_label: "docs",
        name: "write",
        arguments: "{}",
      },
      { id: "ts_1", type: "tool_search_call", status: "completed", arguments: { query: "sql" } },
    ]) {
      expect(
        responses.consume(frame({ type: "response.output_item.done", item }), false)
          .hasTargetContent,
      ).toBe(false);
    }
    expect(responses.hasTargetOutput).toBe(false);

    const gemini = openSameProtocol("gemini");
    expect(
      gemini.consume(
        frame({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "" }] } }] }),
        false,
      ).hasTargetContent,
    ).toBe(false);
    expect(gemini.hasTargetOutput).toBe(false);
  });

  test("property: vendor extension stream payloads always set hasTargetOutput, reset stale output usage, and flag zero-output usage conflicts (40 seeds)", async () => {
    await forEachSeed(40, (random) => {
      const extKey = `vendor_ext_${random.int(1, 999)}`;
      const extVal = random.pick([{ ok: true }, "payload", [1, 2], 7]);

      const chat = openSameProtocol("chat");
      chat.consume(
        frame({
          choices: [{ index: 0, delta: { role: "assistant" } }],
          usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
        }),
        false,
      );
      const chatExt = chat.consume(
        frame({ choices: [{ index: 0, delta: { [extKey]: extVal } }] }),
        false,
      );
      expect(chatExt.hasTargetContent).toBe(true);
      expect(chatExt.hasNewOutput).toBe(true);
      expect(chatExt.outputUsageBoundary).toBe("replace");
      chat.consume(
        frame({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
        }),
        false,
      );
      chat.consume(sse("[DONE]"), false);
      const chatEvidence = chat.billingEvidence();
      expect(chat.usageConflict?.code).toBe("usage_alias_conflict");
      expect(chatEvidence.usage?.output_tokens).toBeUndefined();

      const responses = openSameProtocol("responses");
      const deltaField = random.pick(["delta", "patch", "payload"] as const);
      const respExt = responses.consume(
        frame({ type: `response.${extKey}.delta`, [deltaField]: extVal }),
        false,
      );
      expect(respExt.hasTargetContent).toBe(true);
      expect(respExt.hasNewOutput).toBe(true);
      responses.consume(
        frame({
          type: "response.completed",
          response: {
            id: "r_ext",
            status: "completed",
            output: [],
            usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
          },
        }),
        false,
      );
      const respEvidence = responses.billingEvidence();
      expect(responses.usageConflict?.code).toBe("usage_alias_conflict");
      expect(respEvidence.usage?.output_tokens).toBeUndefined();

      const messages = openSameProtocol("messages");
      messages.consume(
        frame({
          type: "message_start",
          message: { id: "m_ext", usage: { input_tokens: 10, output_tokens: 0 } },
        }),
        false,
      );
      const msgExt = messages.consume(
        frame({
          type: "content_block_delta",
          index: 0,
          delta: { type: `${extKey}_delta`, data: extVal },
        }),
        false,
      );
      expect(msgExt.hasTargetContent).toBe(true);
      expect(msgExt.hasNewOutput).toBe(true);
      messages.consume(
        frame({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 0 },
        }),
        false,
      );
      messages.consume(frame({ type: "message_stop" }), false);
      const msgEvidence = messages.billingEvidence();
      expect(messages.usageConflict?.code).toBe("usage_alias_conflict");
      expect(msgEvidence.usage?.output_tokens).toBeUndefined();

      const gemini = openSameProtocol("gemini");
      const gemExt = gemini.consume(
        frame({
          candidates: [
            {
              index: 0,
              content: { role: "model", parts: [{ [extKey]: extVal }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0, totalTokenCount: 10 },
        }),
        false,
      );
      expect(gemExt.hasTargetContent).toBe(true);
      expect(gemExt.hasNewOutput).toBe(true);
      const gemEvidence = gemini.billingEvidence();
      expect(gemini.usageConflict?.code).toBe("usage_alias_conflict");
      expect(gemEvidence.usage?.output_tokens).toBeUndefined();
      expect(gemEvidence.finalOutputUsage).toBe(false);
      expect(gemEvidence.requiresReportedOutput).toBe(true);
    });
  });

  test("property: Chat same-protocol images, annotations, thinking_blocks, and custom reasoningPath trigger non-text/native output tracking", () => {
    const imgStream = openSameProtocol("chat");
    const imgFrame = imgStream.consume(
      frame({
        choices: [
          {
            index: 0,
            delta: {
              images: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }],
            },
          },
        ],
      }),
      false,
    );
    expect(imgFrame.hasTargetContent).toBe(true);
    expect(imgFrame.nonTextOutput?.image).toBe(true);
    imgStream.consume(
      frame({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
      }),
      false,
    );
    imgStream.consume(sse("[DONE]"), false);
    const imgEvidence = imgStream.billingEvidence();
    expect(imgStream.usageConflict?.code).toBe("usage_alias_conflict");
    expect(imgEvidence.usage?.output_tokens).toBeUndefined();

    const annotationsOnly = openSameProtocol("chat");
    expect(
      annotationsOnly.consume(
        frame({
          choices: [
            {
              index: 0,
              delta: { annotations: [{ type: "url_citation", url: "https://example.com" }] },
            },
          ],
        }),
        false,
      ).hasTargetContent,
    ).toBe(false);

    for (const delta of [
      { thinking_blocks: [{ type: "thinking", thinking: "step" }] },
      { reasoning_details: [{ type: "reasoning.text", text: "step" }] },
    ]) {
      const structured = openSameProtocol("chat");
      const structuredFrame = structured.consume(frame({ choices: [{ index: 0, delta }] }), false);
      expect(structuredFrame.hasTargetContent).toBe(true);
      expect(structuredFrame.hasNewOutput).toBe(true);
    }

    const customReasoning = createProviderStream({
      source: "chat",
      target: "chat",
      usageDialect: "openai",
      model: "test-model",
      overrides: { ...emptyOverrides, chatReasoningPath: ["vendor_thought"] },
      upstreamStatus: 200,
      includeChatUsage: false,
    });
    const customFrame = customReasoning.consume(
      frame({ choices: [{ index: 0, delta: { vendor_thought: "hmm" } }] }),
      false,
    );
    expect(customFrame.hasTargetContent).toBe(true);
    expect(customFrame.hasNewOutput).toBe(true);
  });

  test("property: Responses audio deltas, image_generation_call, completed-only output items, and Gemini executableCode streams reject zero-output billing bypass", () => {
    for (const payloadEvent of [
      { type: "response.audio.delta", delta: "AA==" },
      { type: "response.audio.transcript.delta", delta: "hello" },
      {
        type: "response.output_item.done",
        item: { type: "image_generation_call", id: "ig_1", status: "completed", result: "AA==" },
      },
    ]) {
      const s = openSameProtocol("responses");
      const out = s.consume(frame(payloadEvent), false);
      expect(out.hasTargetContent).toBe(true);
      s.consume(
        frame({
          type: "response.completed",
          response: {
            id: "r_media",
            status: "completed",
            output: [],
            usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
          },
        }),
        false,
      );
      const evidence = s.billingEvidence();
      expect(s.usageConflict?.code).toBe("usage_alias_conflict");
      expect(evidence.usage?.output_tokens).toBeUndefined();
      expect(evidence.finalOutputUsage).toBe(false);
    }

    for (const completedItem of [
      { type: "code_interpreter_call", id: "ci_1", status: "completed", code: "print(1)" },
      { type: "image_generation_call", id: "ig_2", status: "completed", result: "AA==" },
      { type: "vendor_card", id: "vc_1", status: "completed", data: { a: 1 } },
    ]) {
      const s = openSameProtocol("responses");
      const out = s.consume(
        frame({
          type: "response.completed",
          response: {
            id: "r_done_only",
            status: "completed",
            output: [completedItem],
            usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
          },
        }),
        false,
      );
      expect(out.hasTargetContent).toBe(true);
      const evidence = s.billingEvidence();
      expect(s.usageConflict?.code).toBe("usage_alias_conflict");
      expect(evidence.usage?.output_tokens).toBeUndefined();
      expect(evidence.finalOutputUsage).toBe(false);
    }

    for (const field of ["executableCode", "executable_code"] as const) {
      const s = openSameProtocol("gemini");
      const out = s.consume(
        frame({
          candidates: [
            {
              index: 0,
              content: { role: "model", parts: [{ [field]: { language: "PYTHON", code: "1+1" } }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0, totalTokenCount: 10 },
        }),
        false,
      );
      expect(out.hasTargetContent).toBe(true);
      const evidence = s.billingEvidence();
      expect(s.usageConflict?.code).toBe("usage_alias_conflict");
      expect(evidence.usage?.output_tokens).toBeUndefined();
      expect(evidence.finalOutputUsage).toBe(false);
    }

    const emptyExec = openSameProtocol("gemini");
    expect(
      emptyExec.consume(
        frame({
          candidates: [
            {
              index: 0,
              content: { role: "model", parts: [{ executableCode: { language: "PYTHON" } }] },
            },
          ],
        }),
        false,
      ).hasTargetContent,
    ).toBe(false);
  });
});
