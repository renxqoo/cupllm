import { describe, expect, test } from "bun:test";
import { proxyCountTokensRequest, proxyInferenceRequest } from "../proxy.ts";
import type { InferenceRequestLogEntry } from "../request-log-writer.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

function makeChatReply(model = "gpt-4.1", text = "hello") {
  return Response.json({
    id: "cmpl-compat",
    object: "chat.completion",
    created: 1700000000,
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
  });
}

describe("Gateway same-protocol two-pass compat relaxation properties", () => {
  test.each(["ULTRA", "FUTURE", "NEXT_LEVEL"])(
    "property: unknown thinking level %s relaxes only in compat, preserves counting and respects route policy",
    async (thinkingLevel) => {
      const seenGemini: Record<string, unknown>[] = [];
      const seenPrimaryChat: Record<string, unknown>[] = [];
      const seenCountTokens: Record<string, unknown>[] = [];
      let backupFailsWith503 = true;

      const geminiSrv = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (req) => {
          const body = (await req.json()) as Record<string, unknown>;
          const url = new URL(req.url);
          if (url.pathname.includes(":countTokens")) {
            seenCountTokens.push(body);
            return Response.json({ totalTokens: 42 });
          }
          seenGemini.push(body);
          return Response.json({
            candidates: [
              {
                index: 0,
                content: { role: "model", parts: [{ text: "ok" }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
          });
        },
      });
      const chatPrimary = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (req) => {
          const body = (await req.json()) as Record<string, unknown>;
          seenPrimaryChat.push(body);
          return makeChatReply(String(body.model ?? "gpt-4.1"));
        },
      });
      const chatBackup = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => {
          if (backupFailsWith503) {
            return Response.json({ error: { message: "overloaded" } }, { status: 503 });
          }
          return makeChatReply("gpt-4.1", "from-backup");
        },
      });

      const geminiCompatFx = makeGatewayUnitFixture({
        upstreamBaseUrl: `http://127.0.0.1:${geminiSrv.port}`,
        preset: "gemini",
        modelPublicId: "gemini-2.5-pro",
        conversionMode: "compat",
      });
      const geminiStrictFx = makeGatewayUnitFixture({
        upstreamBaseUrl: `http://127.0.0.1:${geminiSrv.port}`,
        preset: "gemini",
        modelPublicId: "gemini-2.5-pro",
        conversionMode: "strict",
      });
      const failoverFx = makeGatewayUnitFixture({
        upstreamBaseUrl: `http://127.0.0.1:${chatPrimary.port}/v1`,
        preset: "openai",
        secondUpstreamBaseUrl: `http://127.0.0.1:${chatBackup.port}`,
        secondPreset: "deepseek",
        modelPublicId: "gpt-4.1",
        conversionMode: "compat",
      });
      const warmPolicyFx = makeGatewayUnitFixture({
        upstreamBaseUrl: `http://127.0.0.1:${chatPrimary.port}/v1`,
        preset: "openai",
        modelPublicId: "o3",
        conversionMode: "compat",
        requestPolicy: { upstream: { chat: { blocked_parameters: ["reasoning_effort"] } } },
      });

      try {
        const geminiBody = {
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          generationConfig: { thinkingConfig: { thinkingLevel } },
        };
        const geminiCompatRes = await proxyInferenceRequest({
          deps: geminiCompatFx.deps,
          operation: "gemini",
          modelFromPath: "gemini-2.5-pro",
          streamFromPath: false,
          request: new Request("http://gw.local/v1beta/models/gemini-2.5-pro:generateContent", {
            method: "POST",
            headers: { "x-goog-api-key": TEST_RAW_KEY, "content-type": "application/json" },
            body: JSON.stringify(geminiBody),
          }),
        });
        expect(geminiCompatRes.status).toBe(200);
        expect(seenGemini).toHaveLength(1);

        const geminiStrictRes = await proxyInferenceRequest({
          deps: geminiStrictFx.deps,
          operation: "gemini",
          modelFromPath: "gemini-2.5-pro",
          streamFromPath: false,
          request: new Request("http://gw.local/v1beta/models/gemini-2.5-pro:generateContent", {
            method: "POST",
            headers: { "x-goog-api-key": TEST_RAW_KEY, "content-type": "application/json" },
            body: JSON.stringify(geminiBody),
          }),
        });
        expect(geminiStrictRes.status).toBe(422);
        expect(await geminiStrictRes.json()).toMatchObject({
          error: { code: 422, gateway_code: "unsupported_capability" },
        });

        for (const budget of [100, 101, 512]) {
          const badBudgetRes = await proxyInferenceRequest({
            deps: geminiCompatFx.deps,
            operation: "gemini",
            modelFromPath: "gemini-2.5-pro",
            streamFromPath: false,
            request: new Request("http://gw.local/v1beta/models/gemini-2.5-pro:generateContent", {
              method: "POST",
              headers: { "x-goog-api-key": TEST_RAW_KEY, "content-type": "application/json" },
              body: JSON.stringify({
                contents: [{ role: "user", parts: [{ text: "hi" }] }],
                generationConfig: {
                  maxOutputTokens: 100,
                  thinkingConfig: { thinkingBudget: budget },
                },
              }),
            }),
          });
          expect(badBudgetRes.status).toBe(422);
          expect(await badBudgetRes.json()).toMatchObject({
            error: { code: 422, gateway_code: "conversion_loss" },
          });

          const combinedBadRes = await proxyInferenceRequest({
            deps: geminiCompatFx.deps,
            operation: "gemini",
            modelFromPath: "gemini-2.5-pro",
            streamFromPath: false,
            request: new Request("http://gw.local/v1beta/models/gemini-2.5-pro:generateContent", {
              method: "POST",
              headers: { "x-goog-api-key": TEST_RAW_KEY, "content-type": "application/json" },
              body: JSON.stringify({
                contents: [{ role: "user", parts: [{ text: "hi" }] }],
                generationConfig: {
                  maxOutputTokens: 100,
                  thinkingConfig: { thinkingLevel, thinkingBudget: budget },
                },
              }),
            }),
          });
          expect(combinedBadRes.status).toBe(422);
          expect(await combinedBadRes.json()).toMatchObject({
            error: { code: 422, gateway_code: "unsupported_capability" },
          });
        }
        const geminiHitsBeforeInvalid = seenGemini.length;
        for (const invalidThinkingConfig of [
          { thinkingLevel: "LOW", thinking_level: "HIGH", thinkingBudget: 512 },
          { thinkingLevel: 123 },
          { thinkingLevel, includeThoughts: "not-bool" },
        ]) {
          const invalidRes = await proxyInferenceRequest({
            deps: geminiCompatFx.deps,
            operation: "gemini",
            modelFromPath: "gemini-2.5-pro",
            streamFromPath: false,
            request: new Request("http://gw.local/v1beta/models/gemini-2.5-pro:generateContent", {
              method: "POST",
              headers: { "x-goog-api-key": TEST_RAW_KEY, "content-type": "application/json" },
              body: JSON.stringify({
                contents: [{ role: "user", parts: [{ text: "hi" }] }],
                generationConfig: { thinkingConfig: invalidThinkingConfig },
              }),
            }),
          });
          expect(invalidRes.status).toBe(422);
          expect(await invalidRes.json()).toMatchObject({
            error: { code: 422, gateway_code: "unsupported_capability" },
          });
        }
        expect(seenGemini.length).toBe(geminiHitsBeforeInvalid);

        let anthropicHits = 0;
        const anthropicSrv = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: () => {
            anthropicHits += 1;
            return Response.json({
              id: "msg_1",
              type: "message",
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 5, output_tokens: 2 },
            });
          },
        });
        const claudeFx = makeGatewayUnitFixture({
          upstreamBaseUrl: `http://127.0.0.1:${anthropicSrv.port}`,
          preset: "anthropic",
          modelPublicId: "claude-sonnet-4-5",
          conversionMode: "compat",
        });
        const msgLogs: InferenceRequestLogEntry[] = [];
        try {
          const badMsgRes = await proxyInferenceRequest({
            deps: {
              ...claudeFx.deps,
              requestLogWriter: {
                ...claudeFx.deps.requestLogWriter,
                mode: "full",
                enqueue: (entry) => void msgLogs.push(entry),
              },
            },
            operation: "messages",
            request: new Request("http://gw.local/v1/messages", {
              method: "POST",
              headers: {
                "x-api-key": TEST_RAW_KEY,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                model: "claude-sonnet-4-5",
                max_tokens: 400,
                thinking: { type: "enabled", budget_tokens: 500 },
                messages: [{ role: "user", content: "hi" }],
              }),
            }),
          });
          expect(badMsgRes.status).toBe(422);
          expect(await badMsgRes.json()).toMatchObject({ error: { code: "conversion_loss" } });
          expect(anthropicHits).toBe(0);
          expect(msgLogs[0]?.attempts).toHaveLength(1);
        } finally {
          claudeFx.close();
          anthropicSrv.stop(true);
        }

        const countRes = await proxyCountTokensRequest({
          deps: geminiCompatFx.deps,
          protocol: "gemini",
          modelFromPath: "gemini-2.5-pro",
          request: new Request("http://gw.local/v1beta/models/gemini-2.5-pro:countTokens", {
            method: "POST",
            headers: { "x-goog-api-key": TEST_RAW_KEY, "content-type": "application/json" },
            body: JSON.stringify(geminiBody),
          }),
        });
        expect(countRes.status).toBe(200);
        expect(await countRes.json()).toEqual({ totalTokens: 42 });
        expect(seenCountTokens).toHaveLength(1);

        const failoverRes = await proxyInferenceRequest({
          deps: failoverFx.deps,
          operation: "chat",
          request: new Request("http://gw.local/v1/chat/completions", {
            method: "POST",
            headers: {
              authorization: `Bearer ${TEST_RAW_KEY}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: "gpt-4.1",
              reasoning_effort: "high",
              messages: [{ role: "user", content: "hi" }],
            }),
          }),
        });
        expect(failoverRes.status).toBe(200);
        expect(failoverRes.headers.get("x-gateway-channel")).toBe("ch-primary");
        expect(seenPrimaryChat).toHaveLength(1);

        backupFailsWith503 = false;
        const warmOk = await proxyInferenceRequest({
          deps: warmPolicyFx.deps,
          operation: "chat",
          request: new Request("http://gw.local/v1/chat/completions", {
            method: "POST",
            headers: {
              authorization: `Bearer ${TEST_RAW_KEY}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "o3", messages: [{ role: "user", content: "hi" }] }),
          }),
        });
        expect(warmOk.status).toBe(200);

        const policyLogs: InferenceRequestLogEntry[] = [];
        const warmPolicyRes = await proxyInferenceRequest({
          deps: {
            ...warmPolicyFx.deps,
            requestLogWriter: {
              ...warmPolicyFx.deps.requestLogWriter,
              mode: "full",
              enqueue: (entry) => void policyLogs.push(entry),
            },
          },
          operation: "chat",
          request: new Request("http://gw.local/v1/chat/completions", {
            method: "POST",
            headers: {
              authorization: `Bearer ${TEST_RAW_KEY}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: "o3",
              reasoning_effort: "high",
              messages: [{ role: "user", content: "hi" }],
            }),
          }),
        });
        expect(warmPolicyRes.status).toBe(422);
        expect(policyLogs).toHaveLength(1);
        expect(policyLogs[0]!.attempts).toHaveLength(1);
      } finally {
        geminiCompatFx.close();
        geminiStrictFx.close();
        failoverFx.close();
        warmPolicyFx.close();
        geminiSrv.stop(true);
        chatPrimary.stop(true);
        chatBackup.stop(true);
      }
    },
  );
});
