import { describe, expect, test } from "bun:test";
import { readStartingAfter } from "../background-responses.ts";
import { classifyUpstreamRefusal } from "../inference/attempt/lifecycle.ts";
import {
  createSharedIdleTimeoutWheel,
  createStreamReadGuard,
} from "../inference/attempt/response/stream-idle-wheel.ts";
import { videoDurationFields } from "../inference/attempt/response/unary-video.ts";
import { dispatchCountTokens } from "../inference/count-tokens.ts";
import { decodeInferenceRequest } from "../inference/request.ts";
import { firstHeldOutput } from "../inference/reservation.ts";
import { isJsonContentType, sanitizeUpstreamContentType } from "../inference/response-headers.ts";
import { readUpstreamError, readUpstreamHeader } from "../inference/upstream-result.ts";
import { relayServiceAnswer } from "../services/relay.ts";
import { describeFile, readProviderFile } from "../provider-files.ts";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

describe("Gateway boundary hardening properties and regressions", () => {
  test("symptom: duplicate multipart scalar fields bypass metering and routing validation", async () => {
    const fx = makeGatewayUnitFixture({
      upstreamBaseUrl: "http://127.0.0.1:1/v1",
      modelPublicId: "whisper-1",
    });
    try {
      const makeReq = async (entries: [string, string | File][]) => {
        const form = new FormData();
        for (const [k, v] of entries) form.append(k, v);
        const tmp = new Response(form);
        const ct = tmp.headers.get("content-type")!;
        return new Request("http://127.0.0.1/v1/audio/transcriptions", {
          method: "POST",
          headers: { "content-type": ct },
          body: new Uint8Array(await tmp.arrayBuffer()),
        });
      };

      const dupModel = await makeReq([
        ["model", "whisper-1"],
        ["model", "gpt-4o"],
        ["file", new File([new Uint8Array([1])], "a.wav")],
      ]);
      await expect(
        decodeInferenceRequest({
          deps: fx.deps,
          request: dupModel,
          operation: "transcription",
          apiKey: fx.apiKeyRecord,
          snapshot: fx.snapshot,
        }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });

      const dupScalar = await makeReq([
        ["model", "whisper-1"],
        ["n", "1"],
        ["n", "10"],
        ["file", new File([new Uint8Array([1])], "a.wav")],
      ]);
      await expect(
        decodeInferenceRequest({
          deps: fx.deps,
          request: dupScalar,
          operation: "transcription",
          apiKey: fx.apiKeyRecord,
          snapshot: fx.snapshot,
        }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });

      const protoKey = await makeReq([
        ["model", "whisper-1"],
        ["__proto__", "polluted"],
      ]);
      await expect(
        decodeInferenceRequest({
          deps: fx.deps,
          request: protoKey,
          operation: "transcription",
          apiKey: fx.apiKeyRecord,
          snapshot: fx.snapshot,
        }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    } finally {
      fx.close();
    }
  });

  test("symptom: MIME confusion, XML/JS types, invalid +json tokens, and prototype header lookups bypass response sanitization", () => {
    for (const unsafe of [
      "text/plain, text/html",
      "text/xml",
      "application/xml",
      "application/rss+xml",
      "text/javascript",
      "application/javascript",
      "text/ecmascript",
      "application/ecmascript",
      "not-a-mime-token",
      "text/plain/extra",
    ]) {
      expect(sanitizeUpstreamContentType(unsafe)).toBe("application/octet-stream");
    }
    expect(sanitizeUpstreamContentType("application/json; charset=utf-8")).toBe(
      "application/json; charset=utf-8",
    );

    expect(isJsonContentType("application/json")).toBe(true);
    expect(isJsonContentType("application/problem+json; charset=utf-8")).toBe(true);
    expect(isJsonContentType("application/json, application/json")).toBe(true);
    expect(isJsonContentType("+json")).toBe(false);
    expect(isJsonContentType("application/+json")).toBe(false);
    expect(isJsonContentType("text/html, application/json")).toBe(false);

    const record = { "X-Test": "one", "x-test": "two" };
    expect(readUpstreamHeader(record, "toString")).toBeNull();
    expect(readUpstreamHeader(record, "constructor")).toBeNull();
    expect(readUpstreamHeader(record, "x-test")).toBe("one, two");
  });

  test("symptom: readUpstreamError discards oversized error bodies and swallows abort signals", async () => {
    const big = new Uint8Array(70_000).fill(65);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(big.subarray(0, 40_000));
        c.enqueue(big.subarray(40_000));
        c.close();
      },
    });
    const truncated = await readUpstreamError(
      { fast: false, response: new Response(stream, { status: 400 }) },
      1_000_000,
      new AbortController().signal,
    );
    expect(truncated.byteLength).toBe(65_536);

    let exactCancelled = false;
    const exactStream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 4; i++) c.enqueue(new Uint8Array(16_384).fill(66));
        c.enqueue(new Uint8Array(16).fill(67));
      },
      cancel() {
        exactCancelled = true;
      },
    });
    const exact = await readUpstreamError(
      { fast: false, response: new Response(exactStream, { status: 400 }) },
      1_000_000,
      new AbortController().signal,
    );
    expect(exact.byteLength).toBe(65_536);
    expect(exactCancelled).toBe(true);

    let primaryHits = 0;
    let backupHits = 0;
    const primary = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        primaryHits += 1;
        return new Response(
          new ReadableStream<Uint8Array>({
            start() {},
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      },
    });
    const backup = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        backupHits += 1;
        return Response.json({
          id: "cmpl-ok",
          object: "chat.completion",
          created: 1700000000,
          model: "gpt-4o",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        });
      },
    });
    const fxFailover = makeGatewayUnitFixture({
      upstreamBaseUrl: `http://127.0.0.1:${primary.port}/v1`,
      secondUpstreamBaseUrl: `http://127.0.0.1:${backup.port}/v1`,
    });
    const failoverDeps = {
      ...fxFailover.deps,
      config: { ...fxFailover.deps.config, firstContentTimeoutMs: 60 },
    };
    try {
      const res = await proxyInferenceRequest({
        deps: failoverDeps,
        operation: "chat",
        request: new Request("http://gw.local/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
        }),
      });
      expect(res.status).toBe(200);
      expect(primaryHits).toBe(1);
      expect(backupHits).toBe(1);
    } finally {
      fxFailover.close();
      primary.stop(true);
      backup.stop(true);
    }

    const aborted = new AbortController();
    aborted.abort(new Error("client_gone"));
    await expect(
      readUpstreamError(
        {
          fast: false,
          response: new Response(
            new ReadableStream<Uint8Array>({
              start() {},
            }),
            { status: 500 },
          ),
        },
        1_000_000,
        aborted.signal,
      ),
    ).rejects.toThrow(/client_gone/);
  });

  test("symptom: classifyUpstreamRefusal lets HTTP 429 override quota_depleted subcode and explicit operator error rules", () => {
    const quota429 = classifyUpstreamRefusal({
      status: 429,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify({ error: { code: "insufficient_quota" } })),
    });
    expect(quota429?.reason).toBe("auth_error");
    expect(quota429?.code).toBe("upstream_quota_depleted");

    const clientRule429 = classifyUpstreamRefusal({
      status: 429,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify({ error: { code: "prompt_policy" } })),
      rules: [
        {
          when_http_status: [429],
          path: "error.code",
          equals: "prompt_policy",
          retry_kind: "client_error",
        },
      ],
    });
    expect(clientRule429).toBeUndefined();

    const authRule429 = classifyUpstreamRefusal({
      status: 429,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify({ error: { code: "account_suspended" } })),
      rules: [
        {
          when_http_status: [429],
          path: "error.code",
          equals: "account_suspended",
          retry_kind: "auth_error",
        },
      ],
    });
    expect(authRule429?.reason).toBe("auth_error");
    expect(authRule429?.code).toBe("auth_error");
  });

  test("symptom: NaN and -Infinity deadlines hang stream idle wheel instead of expiring immediately", async () => {
    const wheel = createSharedIdleTimeoutWheel({ tickMs: 50, nowMs: () => 1_000 });
    try {
      let firedNan = 0;
      let firedNegInf = 0;
      let firedPosInf = 0;
      wheel.register(Number.NaN, () => firedNan++);
      wheel.register(Number.NEGATIVE_INFINITY, () => firedNegInf++);
      const paused = wheel.register(Number.POSITIVE_INFINITY, () => firedPosInf++);
      wheel.sweep(1_000);
      expect(firedNan).toBe(1);
      expect(firedNegInf).toBe(1);
      expect(firedPosInf).toBe(0);
      wheel.touch(paused, Number.NaN);
      wheel.sweep(1_000);
      expect(firedPosInf).toBe(1);
    } finally {
      wheel.clear();
    }

    const reader = new ReadableStream<Uint8Array>({ start() {} }).getReader();
    const guard = createStreamReadGuard({ reader });
    try {
      await expect(guard.readFirst(Number.NaN)).rejects.toMatchObject({
        status: 504,
        code: "first_content_timeout",
      });
    } finally {
      guard.dispose();
    }
  });

  test("symptom: falsy video seconds, invalid starting_after, moderation segmented hold, and out-of-range file metadata bypass guards", async () => {
    expect(
      videoDurationFields(undefined, { seconds: "" }, { seconds: 0, duration: "6.5" }, true),
    ).toEqual({ video_seconds: "6.5", video_ms: "6500" });

    expect(readStartingAfter(undefined)).toBe(-1);
    expect(readStartingAfter("0")).toBe(0);
    expect(readStartingAfter("42")).toBe(42);
    for (const bad of ["", " ", "+1", "01", "0x10", "1e2", "-1", "9007199254740992"]) {
      expect(() => readStartingAfter(bad)).toThrow(
        expect.objectContaining({ status: 400, code: "invalid_request" }),
      );
    }

    const heldMod = firstHeldOutput({
      decoded: {
        operation: "chat",
        isStream: true,
        candidates: 1,
        clientBody: {},
        requestedOutputBound: 8_192,
        routing: { enableThinking: false },
        reservationMeasurement: {},
      } as unknown as Parameters<typeof firstHeldOutput>[0]["decoded"],
      candidates: [{ route: { binding: {} } }] as unknown as Parameters<
        typeof firstHeldOutput
      >[0]["candidates"],
      prices: [],
      segmentTokens: 1_024,
      moderationBuffered: true,
    });
    expect(heldMod).toBe(8_192);

    const fxFiles = makeGatewayUnitFixture({ upstreamBaseUrl: "http://127.0.0.1:1/v1" });
    try {
      const [firstChannel] = [...fxFiles.snapshot.channelsById.values()];
      const [firstKey] = firstChannel!.keys;
      const fileDeps = {
        ...fxFiles.deps,
        db: (() =>
          Promise.resolve([
            {
              file_id: "file_1",
              container_id: null,
              channel_id: firstChannel!.id,
              channel_key_id: firstKey!.id,
            },
          ])) as unknown as typeof fxFiles.deps.db,
        transport: {
          ...fxFiles.deps.transport,
          fetchFast: async () => ({
            fast: true as const,
            status: 200,
            contentType: "application/json",
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(
              JSON.stringify({
                id: "file_1",
                filename: "out.bin",
                size_bytes: -5,
                created_at: 1e15,
              }),
            ),
          }),
        },
      };
      const details = await readProviderFile(
        fileDeps,
        fxFiles.apiKeyRecord,
        "file_1",
        undefined,
        new AbortController().signal,
      );
      expect(details.bytes).toBe(0);
      expect(details.createdAt).toBe(0);
      expect(describeFile(details, "messages").created_at).toBe("1970-01-01T00:00:00.000Z");
    } finally {
      fxFiles.close();
    }
  });

  test("symptom: service relay 204 streaming crash and failed first checkpoint billing ONE_CALL", async () => {
    const fx = makeGatewayUnitFixture({
      upstreamBaseUrl: "http://127.0.0.1:1/v1",
      modelPublicId: "claude-3-5-sonnet",
    });
    try {
      let settledCount = 0;
      let releasedCount = 0;
      const makeCtx = () =>
        ({
          requestId: "req-svc-1",
          apiKey: fx.apiKeyRecord,
          snapshot: fx.snapshot,
          decoded: { operation: "services", startedAtMs: performance.now() },
          admitted: { rateLimit: {} },
          clientSignal: new AbortController().signal,
          drainSignal: new AbortController().signal,
          handoffStreamLifecycle: () => {},
          attempts: [],
          recordRequestLog: () => {},
        }) as unknown as Parameters<typeof relayServiceAnswer>[0]["ctx"];

      const candidate = {
        route: { channelId: "ch-1", channel: { name: "svc-ch" } },
        channelKey: { id: "ck-1" },
        model: { id: "m-1", publicId: "svc-m" },
      } as unknown as Parameters<typeof relayServiceAnswer>[0]["candidate"];

      const nonNull204 = new Response(null, { status: 204 });
      Object.defineProperty(nonNull204, "body", {
        value: new ReadableStream<Uint8Array>({
          start(c) {
            c.close();
          },
        }),
      });
      const noContentResp = await relayServiceAnswer({
        deps: fx.deps,
        ctx: makeCtx(),
        accounting: {
          checkpoint: async () => undefined,
          settleSuccess: async () => {
            settledCount++;
            return {
              chargeId: "c1",
              customerCostAtoms: 0n,
              supplierCostUsdAtoms: 0n,
              subsidyAtoms: 0n,
              usage: {},
            };
          },
          releaseOnFailure: async () => {
            releasedCount++;
          },
        } as unknown as Parameters<typeof relayServiceAnswer>[0]["accounting"],
        candidate,
        result: { fast: false, response: nonNull204 },
        attempt: {
          signal: new AbortController().signal,
          abort: () => {},
          detachClient: () => {},
          release: () => {},
        } as unknown as Parameters<typeof relayServiceAnswer>[0]["attempt"],
        attemptStartedAtMs: performance.now(),
      });
      expect(noContentResp.status).toBe(204);
      expect(settledCount).toBe(1);

      settledCount = 0;
      releasedCount = 0;
      let streamDone: Promise<void> = Promise.resolve();
      const ctx2 = makeCtx();
      (ctx2 as { handoffStreamLifecycle: (p: Promise<void>) => void }).handoffStreamLifecycle = (
        p,
      ) => {
        streamDone = p;
      };
      const failingStreamResp = await relayServiceAnswer({
        deps: fx.deps,
        ctx: ctx2,
        accounting: {
          checkpoint: async () => ({
            status: 503,
            code: "billing_unavailable",
            message: "checkpoint failed",
          }),
          settleSuccess: async () => {
            settledCount++;
            return {
              chargeId: "c2",
              customerCostAtoms: 100n,
              supplierCostUsdAtoms: 0n,
              subsidyAtoms: 0n,
              usage: {},
            };
          },
          releaseOnFailure: async () => {
            releasedCount++;
          },
        } as unknown as Parameters<typeof relayServiceAnswer>[0]["accounting"],
        candidate,
        result: {
          fast: false,
          response: new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(new Uint8Array([1, 2, 3]));
                c.close();
              },
            }),
            { status: 200, headers: { "content-type": "application/octet-stream" } },
          ),
        },
        attempt: {
          signal: new AbortController().signal,
          abort: () => {},
          detachClient: () => {},
          release: () => {},
        } as unknown as Parameters<typeof relayServiceAnswer>[0]["attempt"],
        attemptStartedAtMs: performance.now(),
      });
      const reader = failingStreamResp.body!.getReader();
      await expect(reader.read()).rejects.toThrow(/checkpoint failed/);
      await streamDone;
      expect(settledCount).toBe(0);
      expect(releasedCount).toBe(1);

      const aborted = new AbortController();
      aborted.abort();
      const countRes = await dispatchCountTokens({
        deps: fx.deps,
        protocol: "messages",
        requestId: "req-ct-abort",
        clientBody: { model: "claude-3-5-sonnet", messages: [{ role: "user", content: "hi" }] },
        clientHeaders: new Headers(),
        estimatedTokens: 42,
        candidates: [],
        signal: aborted.signal,
      });
      expect(countRes.status).toBe(499);
    } finally {
      fx.close();
    }
  });
});
