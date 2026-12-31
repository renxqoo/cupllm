import { describe, expect, test } from "bun:test";
import { createMemoryQuotaGuard } from "@gateway/billing";
import type { SQL } from "bun";
import { createGatewayApp } from "../app.ts";
import { loadGatewayConfig } from "../config.ts";
import { createHoldLedger } from "../inference/accounting/hold-ledger.ts";
import { acceptUsage, resolveUsageLimits } from "../inference/usage-bounds.ts";
import { createGatewayMetrics } from "../metrics.ts";
import { putBounded, serializeAttrsCacheKey } from "../pricing-cache.ts";
import { createRequestLogWriter } from "../request-log-writer.ts";
import { decodeServiceRequest } from "../services/call.ts";
import { TEST_KEY_HASH, TEST_KEY_PEPPER, TEST_KEYRING, TEST_RAW_KEY } from "./test-fixture.ts";

function makeGatewayAuthRow(overrides?: Record<string, unknown>) {
  return {
    id: "01960000-0000-7000-8000-000000000031",
    organization_id: "01960000-0000-7000-8000-000000000041",
    key_hash: TEST_KEY_HASH,
    key_prefix: "sk-test-",
    name: "sec-key",
    allowed_models: null,
    rpm_limit: null,
    tpm_limit: null,
    max_concurrency: null,
    spend_limit_atoms: null,
    spend_limit_window: null,
    enabled: true,
    expires_at: null,
    settlement_currency: "USD",
    min_balance_atoms: "0",
    org_max_concurrency: 100,
    org_disabled: false,
    org_overdraft_limit_atoms: null,
    org_matured_topup_atoms: "0",
    org_charged_back: false,
    ...overrides,
  };
}

function createBaseGatewayConfig() {
  return loadGatewayConfig({
    DATABASE_URL: "postgres://u:p@127.0.0.1:5432/db",
    REDIS_URL: "redis://127.0.0.1:1",
    ENCRYPTION_KEYS: TEST_KEYRING,
    KEY_PEPPER: TEST_KEY_PEPPER,
  });
}

describe("gateway boundary and exception security regressions", () => {
  test("symptom BV-01: pricing cache key serialization prevents \\x1f and pipe delimiter collisions and putBounded evicts oldest instead of clearing all", () => {
    for (const separator of ["|", "\u001f", ",", "=", ":", '"', "\u0000"]) {
      for (const value of [1, true, "true", "1", separator]) {
        const left = { a: value, b: separator };
        expect(serializeAttrsCacheKey(left)).toBe(
          serializeAttrsCacheKey({ b: separator, a: value }),
        );
        expect(serializeAttrsCacheKey(left)).not.toBe(
          serializeAttrsCacheKey({ a: `${value}${separator}b=${separator}` }),
        );
      }
    }
    const k1 = serializeAttrsCacheKey({ a: "1\u001fb=string:2" });
    const k2 = serializeAttrsCacheKey({ a: "1", b: "2" });
    expect(k1).not.toBe(k2);
    expect(serializeAttrsCacheKey({ a: "1|b=2" })).not.toBe(k2);

    const map = new Map<string, number>();
    for (let i = 0; i < 4096; i++) {
      putBounded(map, `k${i}`, i);
    }
    expect(map.size).toBe(4096);
    putBounded(map, "k4096", 4096);
    expect(map.size).toBe(4096);
    expect(map.has("k0")).toBe(false);
    expect(map.has("k1")).toBe(true);
    expect(map.has("k4096")).toBe(true);
  });

  test("symptom BV-03: acceptUsage rejects runaway upstream media input/output counts and clamps fake audio_output_tokens on text-only output", () => {
    const limits = resolveUsageLimits(
      { effectiveOutputBound: 100 },
      {
        operation: "chat",
        candidates: 1,
        estimatedInputTokens: 100,
        reservationMeasurement: {},
      },
      { contextWindow: 1000, maxOutputTokens: 200 },
    );

    const fakeAudio = acceptUsage(
      {
        input_tokens: "100",
        output_tokens: "190",
        audio_output_tokens: "1",
      },
      limits,
      () => 20,
      () => ({ estimated: 20, upperBound: 20, hasNonTextOutput: false }),
    );
    expect(fakeAudio.conflict).toBeDefined();
    expect(fakeAudio.usage.output_tokens).toBe("20");
    expect(fakeAudio.usage.audio_output_tokens).toBeUndefined();

    const mediaFlood = acceptUsage(
      {
        input_tokens: "100",
        output_tokens: "10",
        audio_input_tokens: "500",
      },
      limits,
      () => 10,
      () => ({ estimated: 10, upperBound: 10, hasNonTextOutput: false }),
    );
    expect(mediaFlood.conflict).toBeDefined();
    expect(mediaFlood.usage.audio_input_tokens).toBeUndefined();
    expect(mediaFlood.usage.input_tokens).toBe("100");

    const spoofedMediaOutput = acceptUsage(
      {
        input_tokens: "100",
        output_tokens: "10",
        audio_output_tokens: "150",
      },
      limits,
      () => 10,
      () => ({ estimated: 10, upperBound: 10, hasNonTextOutput: false }),
    );
    expect(spoofedMediaOutput.conflict).toBeDefined();
    expect(spoofedMediaOutput.usage.audio_output_tokens).toBeUndefined();
    expect(spoofedMediaOutput.usage.output_tokens).toBe("10");

    const stealthAdditiveAudio = acceptUsage(
      {
        input_tokens: "100",
        output_tokens: "10",
        audio_output_tokens: "5",
      },
      limits,
      () => 10,
      () => ({ estimated: 10, upperBound: 10, hasNonTextOutput: false }),
    );
    expect(stealthAdditiveAudio.conflict).toBeDefined();
    expect(stealthAdditiveAudio.usage.audio_output_tokens).toBeUndefined();
  });

  test("symptom EB-04: hold ledger coverCost does not speculatively 2x-grow when effectiveOutputBound is 0 and deficit is non-positive", async () => {
    const qg = createMemoryQuotaGuard();
    const orgId = "01960000-0000-7000-8000-000000000041";
    await qg.syncBalance({
      organizationId: orgId,
      currency: "USD",
      balanceVersion: 1n,
      cashAtoms: 1_000_000n,
      grantAtoms: 0n,
      subscriptionAtoms: 0n,
      exactAvailAtoms: 1_000_000n,
      frozenDebt: false,
      hydratedAsOfMs: Date.now(),
      nextExpiryMs: 0,
    });

    let topUpCalls = 0;
    const origTopUp = qg.topUpHold.bind(qg);
    qg.topUpHold = async (...args) => {
      topUpCalls += 1;
      return origTopUp(...args);
    };

    const ledger = createHoldLedger({
      deps: { quotaGuard: qg } as unknown as Parameters<typeof createHoldLedger>[0]["deps"],
      ctx: {
        apiKey: {
          organizationId: orgId,
          spendLimitAtoms: null,
          minBalanceAtoms: 0n,
        },
        admitted: {
          lease: { holdAtoms: 1000n, overdraftAtoms: 0n },
          effectiveOutputBound: 0,
          heldOutputBound: 0,
          outputSegmentTokens: 0,
          reservationContext: { modelId: "m1" },
        },
        decoded: {
          requestId: "req-eb04-1",
          estimatedInputTokens: 10,
          reservationMeasurement: {},
        },
      } as unknown as Parameters<typeof createHoldLedger>[0]["ctx"],
      getCustomerSnapshot: () => null,
      estimateCustomerCostAtoms: () => 500n,
    });
    for (const cost of [0n, 1n, 500n, 999n, 1000n]) await ledger.coverCost(cost, {} as never, {});
    expect(topUpCalls).toBe(0);
  });

  test("symptom EB-03: RequestLogWriter strips NUL bytes and unpaired surrogates before persisting rows", async () => {
    const persisted: Record<string, unknown>[] = [];
    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?");
        if (q.includes("INSERT INTO public.inference_request_logs")) {
          const rows = (values[0] as Record<string, unknown>[]) ?? [];
          persisted.push(...rows);
        }
        return [];
      },
      {
        json: (v: unknown) => v,
      },
    ) as unknown as SQL;

    const writer = createRequestLogWriter({
      db: mockDb,
      mode: "full",
      metrics: createGatewayMetrics(),
      flushIntervalMs: 60_000,
      batchSize: 10,
      maxSize: 100,
    });
    writer.enqueue({
      request_id: "req\0-\uD800-1",
      started_at: "2026-12-24T00:00:00.000Z",
      charge_id: null,
      organization_id: "01960000-0000-7000-8000-000000000041",
      api_key_id: "01960000-0000-7000-8000-000000000031",
      operation: "chat",
      model_public_id: "gpt\0-5",
      channel_id: null,
      http_status: 200,
      duration_ms: 10,
      ttft_ms: null,
      error_code: "err\0\uDC00",
      error_message: "bad\0\uD800msg",
      response_id: "resp\0\uD800",
      app_referer: "https://ref.test/\0",
      app_title: "title\0\uDC00",
      tags: ["tag\0\uD800"],
      attempts: [],
      notices: [],
    });
    await writer.close();

    expect(persisted).toHaveLength(1);
    const row = persisted[0]!;
    for (const field of [
      "request_id",
      "model_public_id",
      "error_code",
      "error_message",
      "response_id",
      "app_referer",
      "app_title",
    ]) {
      const value = String(row[field] ?? "");
      expect(value).not.toContain("\0");
      expect(value).toBe(value.toWellFormed());
    }
    const tags = row.tags as string[];
    expect(tags[0]).not.toContain("\0");
    expect(tags[0]).toBe(tags[0]!.toWellFormed());
  });

  test("symptom BV-08: multipart upload rejects File part on non-binary text field and duplicate string+File fields", async () => {
    const mockDb = Object.assign(
      async (strings: TemplateStringsArray) => {
        const q = strings.join("?");
        if (q.includes("FROM public.api_keys")) return [makeGatewayAuthRow()];
        return [];
      },
      { json: (v: unknown) => v },
    ) as unknown as SQL;

    const gw = createGatewayApp({
      db: mockDb,
      quotaGuard: createMemoryQuotaGuard(),
      config: createBaseGatewayConfig(),
    });
    try {
      const badForm = new FormData();
      badForm.append("model", new File(["whisper-1"], "model.txt", { type: "text/plain" }));
      badForm.append("file", new File(["audio"], "a.wav", { type: "audio/wav" }));
      const res1 = await gw.app.fetch(
        new Request("http://gw.local/v1/audio/transcriptions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}` },
          body: badForm,
        }),
      );
      expect(res1.status).toBe(400);

      const dupForm = new FormData();
      dupForm.append("model", "whisper-1");
      dupForm.append("file", "not-a-file");
      dupForm.append("file", new File(["audio"], "a.wav", { type: "audio/wav" }));
      const res2 = await gw.app.fetch(
        new Request("http://gw.local/v1/audio/transcriptions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}` },
          body: dupForm,
        }),
      );
      expect(res2.status).toBe(400);
    } finally {
      await gw.close();
    }
  });

  test("symptom BV-07: decodeServiceRequest rejects non-identity Content-Encoding with 415, malformed JSON with 400, and preserves top-level JSON arrays for pricing", async () => {
    const config = createBaseGatewayConfig();
    const endpoint = {
      id: "01960000-0000-7000-8000-000000000501",
      service: "search-svc",
      path: "/query",
      segments: ["query"],
      method: "POST",
      model: {
        id: "01960000-0000-7000-8000-000000000502",
        publicId: "service/search-svc/query",
        contextWindow: 0,
        maxOutputTokens: 0,
        capabilities: new Set<string>(),
      },
      channelId: "01960000-0000-7000-8000-000000000503",
      upstreamPath: "/query",
      timeoutMs: 5000,
    };
    const snapshot = {
      modelsByPublicId: new Map([[endpoint.model.publicId, endpoint.model]]),
      servicesBySlug: new Map([["search-svc", [endpoint]]]),
      routingPrefsByOrgId: new Map(),
    } as unknown as Parameters<typeof decodeServiceRequest>[0]["snapshot"];
    const apiKey = {
      id: "01960000-0000-7000-8000-000000000031",
      organizationId: "01960000-0000-7000-8000-000000000041",
      allowedModels: null,
    } as unknown as Parameters<typeof decodeServiceRequest>[0]["apiKey"];
    const deps = { config } as unknown as Parameters<typeof decodeServiceRequest>[0]["deps"];

    await expect(
      decodeServiceRequest({
        deps,
        snapshot,
        apiKey,
        requestId: "req-bv07-1",
        target: { slug: "search-svc", path: "/query", search: "" },
        request: new Request("http://gw.local/v1/services/search-svc/query", {
          method: "POST",
          headers: { "content-type": "application/json", "content-encoding": "gzip" },
          body: JSON.stringify({ q: "hello" }),
        }),
      }),
    ).rejects.toMatchObject({ status: 415, code: "unsupported_content_encoding" });

    await expect(
      decodeServiceRequest({
        deps,
        snapshot,
        apiKey,
        requestId: "req-bv07-1b",
        target: { slug: "search-svc", path: "/query", search: "" },
        request: new Request("http://gw.local/v1/services/search-svc/query", {
          method: "POST",
          headers: { "content-type": "text/plain", "content-encoding": "gzip" },
          body: "compressed-bytes",
        }),
      }),
    ).rejects.toMatchObject({ status: 415, code: "unsupported_content_encoding" });

    await expect(
      decodeServiceRequest({
        deps,
        snapshot,
        apiKey,
        requestId: "req-bv07-2",
        target: { slug: "search-svc", path: "/query", search: "" },
        request: new Request("http://gw.local/v1/services/search-svc/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{bad-json",
        }),
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_json" });

    for (const body of ["null", "true", "-3.25", '"word"']) {
      const decoded = await decodeServiceRequest({
        deps,
        snapshot,
        apiKey,
        requestId: "req-bv07-scalar",
        target: { slug: "search-svc", path: "/query", search: "" },
        request: new Request("http://gw.local/v1/services/search-svc/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      });
      expect(new TextDecoder().decode(decoded.service!.body)).toBe(body);
    }
    const decodedArray = await decodeServiceRequest({
      deps,
      snapshot,
      apiKey,
      requestId: "req-bv07-3",
      target: { slug: "search-svc", path: "/query", search: "" },
      request: new Request("http://gw.local/v1/services/search-svc/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([{ q: "a" }, { q: "b" }]),
      }),
    });
    expect(Array.isArray(decodedArray.reservationMeasurement.requestBody)).toBe(true);
    expect((decodedArray.reservationMeasurement.requestBody as unknown[]).length).toBe(2);
  });

  for (const limit of [1, 2, 5]) {
    test(`BV-20: count_tokens consumes RPM even on unknown model and rejects after ${limit} requests`, async () => {
      const qg = createMemoryQuotaGuard();
      const mockDb = Object.assign(
        async (strings: TemplateStringsArray) => {
          const q = strings.join("?");
          if (q.includes("FROM public.api_keys")) return [makeGatewayAuthRow({ rpm_limit: limit })];
          return [];
        },
        { json: (v: unknown) => v },
      ) as unknown as SQL;

      const gw = createGatewayApp({
        db: mockDb,
        quotaGuard: qg,
        config: createBaseGatewayConfig(),
      });
      try {
        const count = () =>
          gw.app.fetch(
            new Request("http://gw.local/v1/messages/count_tokens", {
              method: "POST",
              headers: {
                "x-api-key": TEST_RAW_KEY,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                model: "claude-unknown",
                messages: [{ role: "user", content: "hi" }],
              }),
            }),
          );
        for (let i = 0; i < limit; i++) {
          const response = await count();
          expect(response.status, await response.text()).toBe(404);
        }
        expect((await count()).status).toBe(429);
      } finally {
        await gw.close();
      }
    });
  }

  test("symptom BV-22 and EB-13(1): videos list rejects invalid huge offset with 400 and generation strips unknown pricing_snapshot fields", async () => {
    const mockDb = Object.assign(
      async (strings: TemplateStringsArray) => {
        const q = strings.join("?");
        if (q.includes("FROM public.api_keys")) return [makeGatewayAuthRow()];
        if (q.includes("FROM public.usage_charges")) {
          return [
            {
              id: "01960000-0000-7000-8000-000000000090",
              request_id: "01960000-0000-7000-8000-000000000091",
              response_id: "chatcmpl-gen-eb13",
              model_public_id: "gpt-4o",
              operation: "chat",
              channel_name: "ch-1",
              input_tokens: "10",
              output_tokens: "5",
              cache_read_tokens: "0",
              reasoning_tokens: "0",
              media_units: "0",
              customer_cost_atoms: "100",
              customer_currency: "USD",
              latency_ms: 10,
              ttft_ms: 5,
              pricing_snapshot: {
                rc: "rc-1",
                cc: "cc-1",
                mods: [],
                fx: null,
                tier: "standard",
                supplier_metrics: { internal_cost: 999 },
                internal_secret: "do-not-expose",
              },
              created_at: "2026-12-24T00:00:00.000Z",
            },
          ];
        }
        return [];
      },
      { json: (v: unknown) => v },
    ) as unknown as SQL;

    const gw = createGatewayApp({
      db: mockDb,
      quotaGuard: createMemoryQuotaGuard(),
      config: createBaseGatewayConfig(),
    });
    try {
      for (const offset of ["-5", "-1", "1.2", "1e20", "1000001", "999999999999999999999"]) {
        const response = await gw.app.fetch(
          new Request(`http://gw.local/v1/videos?offset=${offset}`, {
            headers: { authorization: `Bearer ${TEST_RAW_KEY}` },
          }),
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
      }

      const genRes = await gw.app.fetch(
        new Request("http://gw.local/v1/generation?id=chatcmpl-gen-eb13", {
          headers: { authorization: `Bearer ${TEST_RAW_KEY}` },
        }),
      );
      expect(genRes.status).toBe(200);
      const genBody = (await genRes.json()) as {
        data: { pricing_snapshot: Record<string, unknown> };
      };
      expect("supplier_metrics" in genBody.data.pricing_snapshot).toBe(false);
      expect("internal_secret" in genBody.data.pricing_snapshot).toBe(false);
      expect(genBody.data.pricing_snapshot.rc).toBe("rc-1");
      expect(genBody.data.pricing_snapshot.tier).toBe("standard");
    } finally {
      await gw.close();
    }
  });
});
