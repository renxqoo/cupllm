import { describe, expect, test } from "bun:test";
import type { SettlementBatcher, SettlementItem } from "@gateway/billing";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

describe("Gateway response header, error classification, and same-protocol compat hardening", () => {
  test("symptom: non-ASCII upstream content-type on binary unary response throws invalid header error after settlement", async () => {
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl: "http://127.0.0.1:1/v1" });
    const deps = {
      ...fx.deps,
      transport: {
        ...fx.deps.transport,
        tryPrepareDispatchSync: () => null,
        fetchFast: async () => ({
          fast: true as const,
          status: 200,
          contentType: 'audio/mpeg; title="音频"',
          headers: { "content-type": 'audio/mpeg; title="音频"' },
          body: new Uint8Array([1, 2, 3]),
        }),
      },
    };
    try {
      const res = await proxyInferenceRequest({
        deps,
        operation: "speech",
        request: new Request("http://gw.local/v1/audio/speech", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-4o", input: "hello", voice: "alloy" }),
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("audio/mpeg");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
      const st = await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId);
      expect(st?.holdsCount).toBe(0);
    } finally {
      fx.close();
    }
  });

  test("symptom: local runtime error after upstream responds is misclassified as 503 upstream_network_error and penalizes healthy channel key", async () => {
    let primaryHits = 0;
    let backupHits = 0;
    const reply = () =>
      Response.json({
        id: "cmpl-local-err",
        object: "chat.completion",
        created: 1700000000,
        model: "gpt-4o",
        choices: [
          { index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 },
      });
    const primary = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        primaryHits += 1;
        return reply();
      },
    });
    const backup = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        backupHits += 1;
        return reply();
      },
    });
    const fx = makeGatewayUnitFixture({
      upstreamBaseUrl: `http://127.0.0.1:${primary.port}/v1`,
      secondUpstreamBaseUrl: `http://127.0.0.1:${backup.port}/v1`,
      piiMode: "redact",
    });
    let crashLocal = true;
    const originalInspect = fx.deps.piiGuard.inspect.bind(fx.deps.piiGuard);
    const deps = {
      ...fx.deps,
      piiGuard: {
        ...fx.deps.piiGuard,
        inspect: (text: string) => {
          if (crashLocal && text === "hello") throw new TypeError("simulated local crash");
          return originalInspect(text);
        },
      },
    };
    try {
      for (let i = 0; i < 4; i++) {
        const failed = await proxyInferenceRequest({
          deps,
          operation: "chat",
          request: new Request("http://gw.local/v1/chat/completions", {
            method: "POST",
            headers: {
              authorization: `Bearer ${TEST_RAW_KEY}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
          }),
        });
        expect(failed.status).toBe(500);
        expect(await failed.json()).toMatchObject({ error: { code: "internal_error" } });
      }
      expect(primaryHits).toBe(4);
      expect(backupHits).toBe(0);
      const st = await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId);
      expect(st?.holdsCount).toBe(0);

      crashLocal = false;
      const recovered = await proxyInferenceRequest({
        deps,
        operation: "chat",
        request: new Request("http://gw.local/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
        }),
      });
      expect(recovered.status).toBe(200);
      expect(recovered.headers.get("x-gateway-channel")).toBe("ch-primary");
      expect(backupHits).toBe(0);
    } finally {
      fx.close();
      primary.stop(true);
      backup.stop(true);
    }
  });

  test("symptom: unary response header preparation failure occurs after settlement and still charges the customer", async () => {
    const settled: SettlementItem[] = [];
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({
          id: "cmpl-hdr-order",
          object: "chat.completion",
          created: 1700000000,
          model: "gpt-4o",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
    });
    const batcher: SettlementBatcher = {
      submit: async (item) => {
        settled.push(item);
        await fx.quotaGuard.releaseHold(item.organizationId, item.requestId);
        return {
          requestId: item.requestId,
          chargeId: "01960000-0000-7000-8000-000000000099",
          organizationId: item.organizationId,
          status: "COMMITTED",
          subDeductedAtoms: 0n,
          grantDeductedAtoms: 0n,
          cashDeductedAtoms: item.customerCostAtoms,
        };
      },
      databaseReady: async () => true,
      checkpoint: async () => true,
      drain: async () => undefined,
    };
    const fx = makeGatewayUnitFixture({
      upstreamBaseUrl: `http://127.0.0.1:${srv.port}/v1`,
      batcher,
    });
    const channel = fx.snapshot.routesByModelId.get(fx.model.id)![0]!.channel;
    Object.defineProperty(channel, "name", {
      get() {
        throw new TypeError("simulated header preparation failure");
      },
      configurable: true,
    });
    try {
      const res = await proxyInferenceRequest({
        deps: fx.deps,
        operation: "chat",
        request: new Request("http://gw.local/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
        }),
      });
      expect(res.status).toBe(500);
      expect(settled).toHaveLength(0);
      const st = await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId);
      expect(st?.holdsCount).toBe(0);
    } finally {
      fx.close();
      srv.stop(true);
    }
  });

  test("symptom: same-protocol compat route rejects unknown vendor parameter with 422 instead of forwarding to upstream when no statically compatible route exists", async () => {
    const primarySeen: Record<string, unknown>[] = [];
    const backupSeen: Record<string, unknown>[] = [];
    const makeReply = (model: string) =>
      Response.json({
        id: "cmpl-param-fallback",
        object: "chat.completion",
        created: 1700000000,
        model,
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
      });
    const primary = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as Record<string, unknown>;
        primarySeen.push(body);
        return makeReply(String(body.model ?? "o3"));
      },
    });
    const backup = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as Record<string, unknown>;
        backupSeen.push(body);
        return makeReply(String(body.model ?? "gpt-4.1"));
      },
    });
    const compatFx = makeGatewayUnitFixture({
      upstreamBaseUrl: `http://127.0.0.1:${primary.port}/v1`,
      preset: "openai",
      modelPublicId: "o3",
      conversionMode: "compat",
    });
    const strictFx = makeGatewayUnitFixture({
      upstreamBaseUrl: `http://127.0.0.1:${primary.port}/v1`,
      preset: "openai",
      modelPublicId: "o3",
      conversionMode: "strict",
    });
    const multiFx = makeGatewayUnitFixture({
      upstreamBaseUrl: `http://127.0.0.1:${primary.port}/v1`,
      preset: "openai",
      secondUpstreamBaseUrl: `http://127.0.0.1:${backup.port}`,
      secondPreset: "deepseek",
      modelPublicId: "gpt-4.1",
      conversionMode: "compat",
    });
    const policyFx = makeGatewayUnitFixture({
      upstreamBaseUrl: `http://127.0.0.1:${primary.port}/v1`,
      preset: "openai",
      modelPublicId: "o3",
      conversionMode: "compat",
      requestPolicy: { upstream: { chat: { blocked_parameters: ["reasoning_effort"] } } },
    });
    try {
      const compatRes = await proxyInferenceRequest({
        deps: compatFx.deps,
        operation: "chat",
        request: new Request("http://gw.local/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: "o3",
            reasoning_effort: "ultra",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      });
      expect(compatRes.status).toBe(200);
      expect(primarySeen).toHaveLength(1);
      expect(primarySeen[0]?.reasoning_effort).toBe("ultra");

      const strictRes = await proxyInferenceRequest({
        deps: strictFx.deps,
        operation: "chat",
        request: new Request("http://gw.local/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: "o3",
            reasoning_effort: "ultra",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      });
      expect(strictRes.status).toBe(422);
      expect(await strictRes.json()).toMatchObject({ error: { code: "unsupported_capability" } });
      expect(primarySeen).toHaveLength(1);

      const multiRes = await proxyInferenceRequest({
        deps: multiFx.deps,
        operation: "chat",
        request: new Request("http://gw.local/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: "gpt-4.1",
            reasoning_effort: "high",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      });
      expect(multiRes.status).toBe(200);
      expect(multiRes.headers.get("x-gateway-channel")).toBe("ch-backup");
      expect(primarySeen).toHaveLength(1);
      expect(backupSeen).toHaveLength(1);

      const policyRes = await proxyInferenceRequest({
        deps: policyFx.deps,
        operation: "chat",
        request: new Request("http://gw.local/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: "o3",
            reasoning_effort: "ultra",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      });
      expect(policyRes.status).toBe(422);
      expect(await policyRes.json()).toMatchObject({ error: { code: "unsupported_capability" } });
      expect(primarySeen).toHaveLength(1);
    } finally {
      compatFx.close();
      strictFx.close();
      multiFx.close();
      policyFx.close();
      primary.stop(true);
      backup.stop(true);
    }
  });
});
