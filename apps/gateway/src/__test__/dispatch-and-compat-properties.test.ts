import { describe, expect, test } from "bun:test";
import {
  BillingError,
  QuotaUnavailableError,
  type SettlementBatcher,
  type SettlementItem,
} from "@gateway/billing";
import { ModelError } from "@gateway/ai/values";
import { compileRatingPlan, type RateCard } from "@gateway/kernel";
import { classifyMidStreamError } from "../inference/attempt/response/broken-stream.ts";
import { createStreamReadGuard } from "../inference/attempt/response/stream-idle-wheel.ts";
import { handlePreFirstByteError } from "../inference/attempt/response/stream-relay.ts";
import { describeError, isUpstreamFault } from "../inference/failures.ts";
import { proxyInferenceRequest } from "../proxy.ts";
import type { InferenceRequestLogEntry } from "../request-log-writer.ts";
import { buildServiceIndex, serviceRoutes } from "../services/catalog.ts";
import { readServiceTarget } from "../services/call.ts";
import type { CatalogModel, CatalogModelRoute, GatewaySnapshot } from "../snapshot.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

function makeChatReply(model = "gpt-4o", text = "hello") {
  return Response.json({
    id: "cmpl-prop",
    object: "chat.completion",
    created: 1700000000,
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
  });
}

function makeChatStreamReply(model = "gpt-4o", chunks: readonly string[] = ["hello", " world"]) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const text of chunks) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                id: "cmpl-s",
                object: "chat.completion.chunk",
                created: 1700000000,
                model,
                choices: [{ index: 0, delta: { role: "assistant", content: text } }],
              })}\n\n`,
            ),
          );
        }
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id: "cmpl-s",
              object: "chat.completion.chunk",
              created: 1700000000,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
            })}\n\n`,
          ),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function buildServiceSnapshot(
  fx: ReturnType<typeof makeGatewayUnitFixture>,
  method: "GET" | "POST",
  retrySafe: boolean,
): { snapshot: GatewaySnapshot; routes: CatalogModelRoute[] } {
  const rows = [
    {
      model_id: "01960000-0000-7000-8000-000000000602",
      service_id: "01960000-0000-7000-8000-000000000603",
      slug: "web-data",
      method,
      path: "/search",
      retry_safe: retrySafe,
    },
  ];
  const svcModel: CatalogModel = {
    ...fx.model,
    id: rows[0]!.model_id,
    publicId: `service:web-data:${method} /search`,
    allowedOperations: ["services"],
  };
  const modelsById = new Map<string, CatalogModel>([[svcModel.id, svcModel]]);
  const templates = fx.snapshot.routesByModelId.get(fx.model.id)!;
  const routes: CatalogModelRoute[] = serviceRoutes({
    endpoints: rows,
    channels: templates.map(({ channelId, priority, weight }) => ({
      service_id: rows[0]!.service_id,
      channel_id: channelId,
      priority,
      weight,
    })),
  }).map((row) => ({
    ...templates.find(({ channelId }) => channelId === row.channel_id)!,
    id: row.id,
    modelId: row.model_id,
    operations: ["services"],
  }));
  const card: RateCard = {
    id: "01960000-0000-7000-8000-000000000601",
    side: "CUSTOMER",
    currency: "USD",
    basis: "REQUEST_COMPLETION",
    model: svcModel.publicId,
    operation: "*",
    rates: { requests: { numerator: "50000", denominator: "1" } },
    ceilings: { requests: "1" },
  };
  return {
    routes,
    snapshot: {
      ...fx.snapshot,
      modelsById,
      routesByModelId: new Map([[svcModel.id, routes]]),
      servicesBySlug: buildServiceIndex(rows, modelsById),
      pricingPlan: compileRatingPlan({
        rateCards: [card],
        modifiers: [],
        fxRates: [],
        currencyDecimals: fx.snapshot.currencyDecimals,
      }),
    },
  };
}

describe("Gateway dispatch error isolation, 3xx redirect rejection, and two-pass compat properties", () => {
  test.each([
    {
      name: "streaming pre-first-byte TypeError",
      stream: true,
      preOutputChannelCrash: true,
      makeError: () => new TypeError("simulated stream local crash"),
      expectedStatus: 500,
      expectedCode: "internal_error",
    },
    {
      name: "unary QuotaUnavailableError after response",
      stream: false,
      preOutputChannelCrash: false,
      makeError: () => new QuotaUnavailableError("redis unavailable"),
      expectedStatus: 503,
      expectedCode: "quota_unavailable",
    },
    {
      name: "unary RangeError after response",
      stream: false,
      preOutputChannelCrash: false,
      makeError: () => new RangeError("simulated range bug"),
      expectedStatus: 500,
      expectedCode: "internal_error",
    },
  ])(
    "property: post-response local error ($name) never penalizes healthy channel or fails over and logs matching status/code",
    async ({ stream, preOutputChannelCrash, makeError, expectedStatus, expectedCode }) => {
      let primaryHits = 0;
      let backupHits = 0;
      const primary = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => {
          primaryHits += 1;
          return stream ? makeChatStreamReply() : makeChatReply();
        },
      });
      const backup = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => {
          backupHits += 1;
          return stream ? makeChatStreamReply() : makeChatReply();
        },
      });
      const fx = makeGatewayUnitFixture({
        upstreamBaseUrl: `http://127.0.0.1:${primary.port}/v1`,
        secondUpstreamBaseUrl: `http://127.0.0.1:${backup.port}/v1`,
        piiMode: "redact",
      });
      const logs: InferenceRequestLogEntry[] = [];
      let failLocal = true;
      if (preOutputChannelCrash) {
        const primaryChannel = fx.snapshot.routesByModelId.get(fx.model.id)![0]!.channel;
        const origName = primaryChannel.name;
        Object.defineProperty(primaryChannel, "name", {
          get() {
            if (failLocal) throw makeError();
            return origName;
          },
          configurable: true,
        });
      }
      const origInspect = fx.deps.piiGuard.inspect.bind(fx.deps.piiGuard);
      const deps = {
        ...fx.deps,
        requestLogWriter: {
          ...fx.deps.requestLogWriter,
          mode: "full" as const,
          enqueue: (entry: InferenceRequestLogEntry) => void logs.push(entry),
        },
        piiGuard: {
          ...fx.deps.piiGuard,
          inspect: (text: string) => {
            if (failLocal && !preOutputChannelCrash && text === "hello") throw makeError();
            return origInspect(text);
          },
        },
      };
      try {
        for (let i = 0; i < 4; i++) {
          const res = await proxyInferenceRequest({
            deps,
            operation: "chat",
            request: new Request("http://gw.local/v1/chat/completions", {
              method: "POST",
              headers: {
                authorization: `Bearer ${TEST_RAW_KEY}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                model: "gpt-4o",
                stream,
                messages: [{ role: "user", content: "hi" }],
              }),
            }),
          });
          expect(res.status).toBe(expectedStatus);
          expect(await res.json()).toMatchObject({ error: { code: expectedCode } });
        }
        expect(primaryHits).toBe(4);
        expect(backupHits).toBe(0);
        for (const entry of logs) {
          expect(entry.http_status).toBe(expectedStatus);
          expect(entry.error_code).toBe(expectedCode);
          expect(entry.attempts.at(-1)?.status).toBe(expectedStatus);
          expect(entry.attempts.at(-1)?.error_code).toBe(expectedCode);
        }
        const st = await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId);
        expect(st?.holdsCount).toBe(0);

        failLocal = false;
        const ok = await proxyInferenceRequest({
          deps,
          operation: "chat",
          request: new Request("http://gw.local/v1/chat/completions", {
            method: "POST",
            headers: {
              authorization: `Bearer ${TEST_RAW_KEY}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: "gpt-4o",
              stream,
              messages: [{ role: "user", content: "hi" }],
            }),
          }),
        });
        expect(ok.status).toBe(200);
        expect(ok.headers.get("x-gateway-channel")).toBe("ch-primary");
        expect(backupHits).toBe(0);
      } finally {
        fx.close();
        primary.stop(true);
        backup.stop(true);
      }
    },
  );

  test("property: handlePreFirstByteError rethrows non-ModelError local crashes and retries upstream ModelError", async () => {
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl: "http://127.0.0.1:1/v1" });
    const ac = new AbortController();
    const baseScope = {
      deps: fx.deps,
      ctx: {
        requestId: "01960000-0000-7000-8000-000000000888",
        apiKey: fx.apiKeyRecord,
        admitted: {
          currency: "USD" as const,
          maxEstAtoms: 100n,
          holdId: "01960000-0000-7000-8000-000000000888",
          spendWindowKey: "LIFETIME",
          memberUserId: null,
          estTokens: 10n,
          heldAtoms: 100n,
        },
        decoded: {
          operation: "chat" as const,
          stream: true,
          clientBody: {},
          estimatedInputTokens: 10,
          candidates: 1,
          geminiStreamJsonArray: false,
        },
        clientSignal: ac.signal,
        drainSignal: ac.signal,
        startedAtMs: performance.now(),
        attempts: [],
      },
      accounting: { isFinalized: false },
      candidate: fx.snapshot.routesByModelId.get(fx.model.id)![0]!,
      attemptStartedAtMs: performance.now(),
      fallbackMessage: "stream failed",
    } as unknown as Parameters<typeof handlePreFirstByteError>[0];
    try {
      for (const localErr of [
        new TypeError("local type error"),
        new RangeError("local range error"),
        new QuotaUnavailableError("redis outage"),
        new Error("plain local error"),
      ]) {
        await expect(handlePreFirstByteError({ ...baseScope, error: localErr })).rejects.toBe(
          localErr,
        );
      }
      const upstreamRetry = await handlePreFirstByteError({
        ...baseScope,
        error: new ModelError(502, "upstream_stream_error", "socket reset"),
      });
      expect(upstreamRetry).toMatchObject({
        kind: "retry",
        status: 502,
        code: "upstream_stream_error",
        reason: "stream_error",
      });

      expect(classifyMidStreamError(new TypeError("mid-stream local crash"))).toMatchObject({
        status: 500,
        code: "internal_error",
      });
      expect(classifyMidStreamError(new QuotaUnavailableError("redis down"))).toMatchObject({
        status: 503,
        code: "quota_unavailable",
      });
      expect(
        classifyMidStreamError(new ModelError(502, "upstream_stream_error", "reset")),
      ).toMatchObject({
        status: 502,
        code: "upstream_stream_error",
      });
      for (const localErr of [
        new ModelError(503, "gateway_draining", "draining"),
        new BillingError("billing_unavailable", "storage unavailable", 503),
        new BillingError("settlement_claimed", "claimed", 503),
        new BillingError("QUOTA_HYDRATION_FAILED", "hydration retries exceeded", 503),
        new BillingError("INVALID_STATE", "corrupt int", 500),
        new QuotaUnavailableError("redis down"),
        new TypeError("local bug"),
      ]) {
        expect(isUpstreamFault(describeError(localErr))).toBe(false);
        expect(isUpstreamFault(classifyMidStreamError(localErr))).toBe(false);
      }
      expect(
        isUpstreamFault(
          classifyMidStreamError(new ModelError(502, "upstream_stream_error", "eof")),
        ),
      ).toBe(true);

      const failingReader = {
        read: async () => {
          throw new Error("ECONNRESET");
        },
        cancel: async () => undefined,
        releaseLock: () => undefined,
      } as unknown as ReadableStreamDefaultReader<Uint8Array>;
      const guard = createStreamReadGuard({
        reader: failingReader,
        clientSignal: ac.signal,
        drainSignal: ac.signal,
        disconnectGraceMs: () => 0,
      });
      try {
        await guard.readFirst(performance.now() + 5_000);
        throw new Error("expected readFirst to reject");
      } catch (err) {
        expect(err).toBeInstanceOf(ModelError);
        expect((err as ModelError).status).toBe(502);
        expect((err as ModelError).code).toBe("upstream_stream_error");
      } finally {
        guard.dispose();
      }
    } finally {
      fx.close();
    }
  });

  test.each([true, false])(
    "property: maxBodyBytes overflow (fast=%s) fails over with invalid_answer on inference and maps to invalid_upstream on retry-safe and non-retry-safe services",
    async (fastPath) => {
      let primaryHits = 0;
      let backupHits = 0;
      const fx = makeGatewayUnitFixture({
        upstreamBaseUrl: "http://127.0.0.1:1/v1",
        secondUpstreamBaseUrl: "http://127.0.0.1:2/v1",
        maxBodyBytes: 4096,
      });
      const logs: InferenceRequestLogEntry[] = [];
      const oversized = () =>
        fastPath
          ? {
              fast: true as const,
              status: 200,
              headers: { "content-type": "application/json" },
              contentType: "application/json",
              body: new Uint8Array(8192).fill(97),
            }
          : {
              fast: false as const,
              response: new Response(new Uint8Array(8192).fill(97), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            };
      const deps = {
        ...fx.deps,
        requestLogWriter: {
          ...fx.deps.requestLogWriter,
          mode: "full" as const,
          enqueue: (entry: InferenceRequestLogEntry) => void logs.push(entry),
        },
        transport: {
          ...fx.deps.transport,
          tryPrepareDispatchSync: () => null,
          fetchFast: async (url: URL) => {
            if (url.href.includes(":1/")) {
              primaryHits += 1;
              return oversized();
            }
            backupHits += 1;
            return { fast: false as const, response: makeChatReply() };
          },
        },
      };
      try {
        const res = await proxyInferenceRequest({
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
        expect(res.status).toBe(200);
        expect(primaryHits).toBe(1);
        expect(backupHits).toBe(1);
        expect(logs[0]?.attempts[0]).toMatchObject({
          status: 502,
          retry_kind: "invalid_answer",
          error_code: "invalid_upstream",
        });

        for (const retrySafe of [true, false]) {
          let svcPrimary = 0;
          let svcBackup = 0;
          const svcLogs: InferenceRequestLogEntry[] = [];
          const svcFx = makeGatewayUnitFixture({
            preset: "http_api",
            upstreamBaseUrl: "http://127.0.0.1:1",
            secondUpstreamBaseUrl: "http://127.0.0.1:2",
            maxBodyBytes: 4096,
          });
          const { snapshot: svcSnapshot } = buildServiceSnapshot(svcFx, "POST", retrySafe);
          const svcDeps = {
            ...svcFx.deps,
            snapshotStore: { ...svcFx.deps.snapshotStore, get: () => svcSnapshot },
            requestLogWriter: {
              ...svcFx.deps.requestLogWriter,
              mode: "full" as const,
              enqueue: (entry: InferenceRequestLogEntry) => void svcLogs.push(entry),
            },
            transport: {
              ...svcFx.deps.transport,
              tryPrepareDispatchSync: () => null,
              fetchFast: async (url: URL) => {
                if (url.href.includes(":1/")) {
                  svcPrimary += 1;
                  return oversized();
                }
                svcBackup += 1;
                return { fast: false as const, response: Response.json({ ok: true }) };
              },
            },
          };
          try {
            const svcRes = await proxyInferenceRequest({
              deps: svcDeps,
              operation: "services",
              service: readServiceTarget("http://gw.local/v1/services/web-data/search"),
              request: new Request("http://gw.local/v1/services/web-data/search", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${TEST_RAW_KEY}`,
                  "content-type": "application/json",
                },
                body: "{}",
              }),
            });
            expect(svcPrimary).toBe(1);
            expect(svcBackup).toBe(retrySafe ? 1 : 0);
            expect(svcRes.status).toBe(retrySafe ? 200 : 503);
            expect(svcLogs[0]?.attempts[0]).toMatchObject({
              status: 502,
              retry_kind: "invalid_answer",
              error_code: "invalid_upstream",
            });
          } finally {
            svcFx.close();
          }
        }
      } finally {
        fx.close();
      }
    },
  );

  test.each(["text/html; charset=utf-8", "image/svg+xml", "application/xml"])(
    "property: HTTP 200 logical client_error with %s is sanitized and free",
    async (mime) => {
      const settled: SettlementItem[] = [];
      const srv = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          new Response(
            JSON.stringify({
              error: {
                message: "bad tool schema",
                type: "invalid_request_error",
                code: "invalid_request",
              },
            }),
            {
              status: 200,
              headers: { "content-type": mime },
            },
          ),
      });
      const batcher: SettlementBatcher = {
        submit: async (item) => {
          settled.push(item);
          await fx.quotaGuard.releaseHold(item.organizationId, item.requestId);
          return {
            requestId: item.requestId,
            chargeId: "01960000-0000-7000-8000-000000000778",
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
        channelName: "中文-错误通道",
        errorRules: [{ path: "error.code", equals: "invalid_request", retry_kind: "client_error" }],
      });
      try {
        const res = await proxyInferenceRequest({
          deps: fx.deps,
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
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toBe("application/octet-stream");
        expect(res.headers.get("x-gateway-channel")).toMatch(/^[\x20-\x7e]+$/);
        expect(settled).toHaveLength(0);
        expect(
          (await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount,
        ).toBe(0);
      } finally {
        fx.close();
        srv.stop(true);
      }
    },
  );

  test("symptom: local runtime error after upstream 200 on retry-safe API service penalizes healthy channel and fails over", async () => {
    let primaryHits = 0;
    let backupHits = 0;
    const primary = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        primaryHits += 1;
        return Response.json({ ok: true });
      },
    });
    const backup = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        backupHits += 1;
        return Response.json({ ok: true });
      },
    });
    const fx = makeGatewayUnitFixture({
      preset: "http_api",
      upstreamBaseUrl: `http://127.0.0.1:${primary.port}`,
      secondUpstreamBaseUrl: `http://127.0.0.1:${backup.port}`,
    });
    const { snapshot, routes: svcRouteList } = buildServiceSnapshot(fx, "GET", true);
    expect(svcRouteList).toHaveLength(2);
    let crashHeader = true;
    const primaryChannel = svcRouteList[0]!.channel;
    const origName = primaryChannel.name;
    Object.defineProperty(primaryChannel, "name", {
      get() {
        if (crashHeader) throw new TypeError("simulated service header crash");
        return origName;
      },
      configurable: true,
    });
    const deps = {
      ...fx.deps,
      snapshotStore: { ...fx.deps.snapshotStore, get: () => snapshot },
    };
    try {
      const target = readServiceTarget("http://gw.local/v1/services/web-data/search");
      for (let i = 0; i < 4; i++) {
        const res = await proxyInferenceRequest({
          deps,
          operation: "services",
          service: target,
          request: new Request("http://gw.local/v1/services/web-data/search", {
            method: "GET",
            headers: { authorization: `Bearer ${TEST_RAW_KEY}` },
          }),
        });
        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({ error: { code: "internal_error" } });
      }
      expect(primaryHits).toBe(4);
      expect(backupHits).toBe(0);
      expect(
        (await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount,
      ).toBe(0);

      crashHeader = false;
      const recovered = await proxyInferenceRequest({
        deps,
        operation: "services",
        service: target,
        request: new Request("http://gw.local/v1/services/web-data/search", {
          method: "GET",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}` },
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

  test.each([301, 302, 303, 307, 308])(
    "property: API service redirect %i overrides retry-like body and cancels without failover",
    async (status) => {
      let backupHits = 0;
      let redirectBodyCancelled = false;
      const fx = makeGatewayUnitFixture({
        preset: "http_api",
        upstreamBaseUrl: "http://127.0.0.1:1",
        secondUpstreamBaseUrl: "http://127.0.0.1:2",
      });
      const { snapshot } = buildServiceSnapshot(fx, "GET", true);
      const deps = {
        ...fx.deps,
        snapshotStore: { ...fx.deps.snapshotStore, get: () => snapshot },
        transport: {
          ...fx.deps.transport,
          tryPrepareDispatchSync: () => null,
          fetchFast: async (url: URL) => {
            if (url.href.includes(":2/")) backupHits += 1;
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    JSON.stringify({ error: { code: "rate_limit_exceeded" } }),
                  ),
                );
              },
              cancel() {
                redirectBodyCancelled = true;
              },
            });
            return {
              fast: false as const,
              response: new Response(body, {
                status,
                headers: { location: "https://evil.example/x", "content-type": "application/json" },
              }),
            };
          },
        },
      };
      try {
        const res = await proxyInferenceRequest({
          deps,
          operation: "services",
          service: readServiceTarget("http://gw.local/v1/services/web-data/search"),
          request: new Request("http://gw.local/v1/services/web-data/search", {
            method: "GET",
            headers: { authorization: `Bearer ${TEST_RAW_KEY}` },
          }),
        });
        expect(res.status).toBe(502);
        expect(await res.json()).toMatchObject({ error: { code: "upstream_redirect" } });
        expect(backupHits).toBe(0);
        expect(redirectBodyCancelled).toBe(true);
      } finally {
        fx.close();
      }
    },
  );

  test.each([301, 302, 303, 307, 308])(
    "symptom: HTTP %i redirect on non-JSON inference operation is coerced to billed HTTP 200",
    async (redirectStatus) => {
      const settled: SettlementItem[] = [];
      const srv = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          new Response("redirecting", {
            status: redirectStatus,
            headers: { location: "https://evil.example/audio.mp3", "content-type": "text/plain" },
          }),
      });
      const batcher: SettlementBatcher = {
        submit: async (item) => {
          settled.push(item);
          await fx.quotaGuard.releaseHold(item.organizationId, item.requestId);
          return {
            requestId: item.requestId,
            chargeId: "01960000-0000-7000-8000-000000000777",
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
      try {
        const res = await proxyInferenceRequest({
          deps: fx.deps,
          operation: "speech",
          request: new Request("http://gw.local/v1/audio/speech", {
            method: "POST",
            headers: {
              authorization: `Bearer ${TEST_RAW_KEY}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4o", input: "hello", voice: "alloy" }),
          }),
        });
        expect(res.status).toBe(502);
        expect(await res.json()).toMatchObject({ error: { code: "upstream_redirect" } });
        expect(settled).toHaveLength(0);
        expect(
          (await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount,
        ).toBe(0);
      } finally {
        fx.close();
        srv.stop(true);
      }
    },
  );
});
