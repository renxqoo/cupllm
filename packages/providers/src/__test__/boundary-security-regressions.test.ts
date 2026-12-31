import { describe, expect, test } from "bun:test";
import { createPiiGuard } from "../pii-guard.ts";
import { fetchCommunityPricingCatalog } from "../pricing-sync.ts";
import { sendProbe } from "../probe-http.ts";

describe("providers boundary and exception security regressions", () => {
  test("symptom BV-11: streaming PII guard stays linear on adversarial Bearer and spaced-digit inputs and redacts 28-char PEM headers", () => {
    const guard = createPiiGuard({ mode: "redact" });

    const bearerInput = "Bearer ".repeat(1500) + "Bearer sk-ant-api03-1234567890abcdef1234567890";
    const startedBearer = performance.now();
    const s1 = guard.openStream();
    let streamedBearer = "";
    for (let i = 0; i < bearerInput.length; i += 20) {
      streamedBearer += s1.push(bearerInput.slice(i, i + 20)).text;
    }
    streamedBearer += s1.end().text;
    expect(performance.now() - startedBearer).toBeLessThan(500);
    expect(streamedBearer).toBe(guard.inspect(bearerInput).text);
    expect(streamedBearer).not.toContain("sk-ant-api03-");

    const spacedInput = "4 4 4 4 ".repeat(1500);
    const startedSpaced = performance.now();
    const s2 = guard.openStream();
    let streamedSpaced = "";
    for (let i = 0; i < spacedInput.length; i += 20) {
      streamedSpaced += s2.push(spacedInput.slice(i, i + 20)).text;
    }
    streamedSpaced += s2.end().text;
    expect(performance.now() - startedSpaced).toBeLessThan(500);
    expect(streamedSpaced).toBe(guard.inspect(spacedInput).text);

    const bearerWsInput = `Bearer${" ".repeat(16_000)}sk-ant-api03-1234567890abcdef1234567890`;
    const startedWs = performance.now();
    const sWs = guard.openStream();
    let streamedWs = sWs.push("Bearer").text;
    for (let i = 0; i < 16_000; i++) {
      streamedWs += sWs.push(" ").text;
    }
    streamedWs += sWs.push("sk-ant-api03-1234567890abcdef1234567890").text;
    streamedWs += sWs.end().text;
    expect(performance.now() - startedWs).toBeLessThan(300);
    expect(streamedWs).toBe(guard.inspect(bearerWsInput).text);
    expect(streamedWs).not.toContain("sk-ant-api03-");

    const longLabel = "1234567890123456789012345678 ";
    const pemPart1 = `-----BEGIN ${longLabel}PRIVATE `;
    const pemPart2 = `KEY-----\nMIIFDjBABgkqhkiG9w0BBQ0wMzAbBgkqhkiG9w0BBQwwDgQI\n-----END ${longLabel}PRIVATE KEY-----`;
    const sPem = guard.openStream();
    const pemStreamed = sPem.push(pemPart1).text + sPem.push(pemPart2).text + sPem.end().text;
    expect(pemStreamed).toBe(guard.inspect(pemPart1 + pemPart2).text);
    expect(pemStreamed).not.toContain("MIIFDjBABgkqhkiG9w0BBQ0wMzAbBgkqhkiG9w0BBQwwDgQI");
  });

  test("BV-11 all PEM labels of length 25 to 32 hide the entire payload for every split", () => {
    const guard = createPiiGuard({ mode: "redact" });
    for (let length = 25; length <= 32; length++) {
      const label = "A".repeat(length - 1) + " PRIVATE KEY";
      const pem = `-----BEGIN ${label}-----\nMIIFDjBABgkqhkiG9w0BBQ0wMzAbBgkqhkiG9w0BBQwwDgQI\n-----END ${label}-----`;
      const expected = guard.inspect(pem).text;
      expect(expected).not.toContain("MIIFDjBA");
      for (let i = 0; i <= pem.length; i++) {
        const stream = guard.openStream();
        expect(
          stream.push(pem.slice(0, i)).text + stream.push(pem.slice(i)).text + stream.end().text,
        ).toBe(expected);
      }
    }
  });

  test("symptom EB-09: sendProbe redacts JSON secret fields and signed outbound credential headers in error messages", async () => {
    const rawSecret = JSON.stringify({
      apiKey: "azure-secret-value-999999",
      client_secret: "gcp-client-secret-888888",
      access_token: "oauth-token-777777",
    });
    const probeRes = await sendProbe(
      {
        providerPreset: "azure-openai",
        baseUrl: "http://127.0.0.1:9999",
        secret: rawSecret,
        allowPrivateUpstream: true,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              error: {
                message:
                  "bad key azure-secret-value-999999 and gcp-client-secret-888888 and oauth-token-777777",
              },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch,
      },
      {
        url: new URL("http://127.0.0.1:9999/openai/deployments/gpt/chat/completions"),
        method: "POST",
        headers: {},
        body: "{}",
        auth: { scheme: "azure_key" },
      },
    );
    expect(probeRes.error).not.toBeNull();
    expect(probeRes.error?.message).not.toContain("azure-secret-value-999999");
    expect(probeRes.error?.message).not.toContain("gcp-client-secret-888888");
    expect(probeRes.error?.message).not.toContain("oauth-token-777777");

    const customHeaderRes = await sendProbe(
      {
        providerPreset: "custom",
        baseUrl: "http://127.0.0.1:9999",
        secret: "custom-raw-secret-123456",
        allowPrivateUpstream: true,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ error: { message: "rejected custom-raw-secret-123456" } }),
            { status: 403, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch,
      },
      {
        url: new URL("http://127.0.0.1:9999/v1/models"),
        method: "GET",
        headers: {},
        auth: { scheme: "header", header_name: "x-custom-auth", prefix: "Token " },
      },
    );
    expect(customHeaderRes.error?.message).not.toContain("custom-raw-secret-123456");
  });

  for (const source of ["openrouter", "litellm"] as const) {
    test(`BV-24: already-aborted ${source} sync is rejected before dispatch`, async () => {
      for (const reason of [undefined, new Error("caller_cancelled")]) {
        await expect(
          fetchCommunityPricingCatalog(source, {
            catalogUrl: "http://127.0.0.1:1/models.json",
            allowPrivate: true,
            signal: AbortSignal.abort(reason),
          }),
        ).rejects.toMatchObject({ code: "upstream_not_dispatched" });
      }
    });
  }
});
