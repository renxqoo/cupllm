import { describe, expect, test } from "bun:test";
import { inspectMeteredRequestSignals } from "../metering-attrs.ts";
import { extractRequestPricingMetrics } from "../pricing-metrics.ts";
import { geminiStreamCodec } from "../protocol/gemini/stream-codec.ts";
import { createGeminiJsonArrayStreamTransform } from "../protocol/gemini/stream-json.ts";
import { messagesStreamCodec } from "../protocol/messages/stream-codec.ts";
import { playgroundImageUrls } from "../protocol/playground/request.ts";
import { transformRequestTexts } from "../protocol/review/request.ts";
import {
  extractResponseText,
  hasNonTextResponseOutput,
  replaceResponseText,
} from "../protocol/review/response.ts";
import { readInlineText } from "../protocol/shared/document.ts";
import { collectFileReferences } from "../protocol/shared/file-references.ts";
import { reserveRequestTokens } from "../protocol/usage/input-tokens.ts";
import { SSEParser } from "../protocol/wire/sse.ts";
import { getProviderStreamFraming } from "../provider/stream-framing.ts";
import { ModelError } from "../values/errors.ts";

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 255]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function buildBedrockFrame(payloadText: string): Uint8Array {
  const payload = new TextEncoder().encode(payloadText);
  const totalLen = 16 + payload.length;
  const buf = new Uint8Array(totalLen);
  const view = new DataView(buf.buffer);
  view.setUint32(0, totalLen, false);
  view.setUint32(4, 0, false);
  view.setUint32(8, crc32(buf.subarray(0, 8)), false);
  buf.set(payload, 12);
  view.setUint32(totalLen - 4, crc32(buf.subarray(0, totalLen - 4)), false);
  return buf;
}

describe("ai boundary and exception security regressions", () => {
  test("symptom BV-02: null file_id with remote file_url reserves non-zero attachment tokens", () => {
    const responsesTokens = reserveRequestTokens("responses", {
      model: "gpt-5",
      input: [
        {
          role: "user",
          content: [{ type: "input_file", file_id: null, file_url: "https://example.com/a.pdf" }],
        },
      ],
    });
    expect(responsesTokens).toBeGreaterThanOrEqual(4096n);

    const chatTokens = reserveRequestTokens("chat", {
      model: "gpt-5",
      messages: [
        {
          role: "user",
          content: [{ type: "file", file: { file_url: "https://example.com/b.pdf" } }],
        },
      ],
    });
    expect(chatTokens).toBeGreaterThanOrEqual(4096n);

    const bigPngBase64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x20, 0x00, 0x00, 0x00, 0x20, 0x00,
    ]).toString("base64");
    const lowerDataImg = reserveRequestTokens("chat", {
      model: "gpt-5",
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${bigPngBase64}` } },
          ],
        },
      ],
    });
    const upperDataImg = reserveRequestTokens("chat", {
      model: "gpt-5",
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `DATA:image/png;base64,${bigPngBase64}` } },
          ],
        },
      ],
    });
    expect(upperDataImg).toBe(lowerDataImg);
    expect(upperDataImg).toBeGreaterThan(4096);
  });

  test("symptom BV-05 and BV-01: web_search_options ignores tool_choice none and reasoning_effort length is capped", () => {
    const signals = inspectMeteredRequestSignals(
      {
        model: "gpt-5",
        tool_choice: "none",
        web_search_options: { search_context_size: "medium" },
        reasoning_effort: "x".repeat(500),
        messages: [{ role: "user", content: "hi" }],
      },
      "chat",
    );
    expect(signals.hostedTools.has("web_search_calls")).toBe(true);
    expect(signals.attrs?.reasoning_effort).toBeUndefined();

    const normal = inspectMeteredRequestSignals(
      {
        model: "gpt-5",
        reasoning_effort: "high",
        messages: [{ role: "user", content: "hi" }],
      },
      "chat",
    );
    expect(normal.attrs?.reasoning_effort).toBe("high");
  });

  test("symptom BV-06: invalid pricing metrics throw 400 ModelError instead of silently falling back to null", () => {
    expect(() =>
      extractRequestPricingMetrics("images", { steps: 0, num_inference_steps: 50 }),
    ).toThrow(ModelError);
    expect(() => extractRequestPricingMetrics("images", { n: 1.5 })).toThrow(ModelError);
    expect(() => extractRequestPricingMetrics("images", { width: -10 })).toThrow(ModelError);
    expect(() => extractRequestPricingMetrics("images", { size: "1024x1024x99" })).toThrow(
      ModelError,
    );
    expect(() => extractRequestPricingMetrics("videos", { fps: 0 })).toThrow(ModelError);

    const autoSize = extractRequestPricingMetrics("images", { size: "auto", n: 2 });
    expect(autoSize.n).toBe("2");
    expect(() => extractRequestPricingMetrics("images", { size: "1000000x1000000" })).toThrow(
      ModelError,
    );
  });

  test("symptom BV-14: deeply double-encoded file URIs and oversized URIs terminate in bounded time", () => {
    let encoded = "../v1/files/secret";
    for (let i = 0; i < 60; i++) encoded = encodeURIComponent(encoded);
    const started = performance.now();
    collectFileReferences({
      contents: [
        {
          role: "user",
          parts: [{ fileData: { fileUri: `https://example.com/${encoded}` } }],
        },
      ],
    });
    expect(performance.now() - started).toBeLessThan(200);

    const oversized = `https://example.com/v1/files/${"a".repeat(9000)}`;
    expect(
      collectFileReferences({
        contents: [{ role: "user", parts: [{ fileData: { fileUri: oversized } }] }],
      }),
    ).toEqual([]);
  });

  test("symptom BV-23: playgroundImageUrls allows only http/https and base64 raster data URIs", () => {
    const urls = playgroundImageUrls({
      data: [
        { url: "https://cdn.example.com/img.png" },
        { url: "javascript:alert(1)" },
        { url: "data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=" },
        { url: "/internal/admin" },
        { url: "data:image/png;base64,iVBORw0KGgo=" },
      ],
    });
    expect(urls).toEqual(["https://cdn.example.com/img.png", "data:image/png;base64,iVBORw0KGgo="]);
  });

  test("symptom BV-13: readInlineText handles uppercase/whitespace/plain data URLs and response review scans citation titles", async () => {
    const encoded = Buffer.from("secret text").toString("base64");
    expect(
      readInlineText(
        `DATA:TEXT/PLAIN;CHARSET=UTF-8;BASE64,${encoded.slice(0, 4)} ${encoded.slice(4)}`,
      )?.text,
    ).toBe("secret text");
    expect(readInlineText("data:text/plain,hello%20world")?.text).toBe("hello world");

    const response = {
      id: "chatcmpl-1",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "See link",
            annotations: [
              {
                type: "url_citation",
                url_citation: { title: "Leaked secret title", url: "https://example.com" },
              },
            ],
          },
        },
      ],
    };
    const source = extractResponseText(response, "chat", "answer");
    expect(source).toContain("Leaked secret title");
    const rewritten = replaceResponseText(
      response,
      "chat",
      "answer",
      source,
      source.replaceAll("secret", "[REDACTED]"),
      "req-1",
    ) as {
      choices: { message: { annotations: { url_citation: { title: string } }[] } }[];
    };
    expect(rewritten.choices[0]!.message.annotations[0]!.url_citation.title).toBe(
      "Leaked [REDACTED] title",
    );

    const req = {
      messages: [
        {
          role: "user",
          content: [{ type: "input_audio", input_audio: { transcript: "secret audio" } }],
        },
      ],
    };
    const reqRewritten = await transformRequestTexts(req, "chat", async (text) => ({
      blocked: false,
      text: text.replaceAll("secret", "[REDACTED]"),
    }));
    const reqBody = reqRewritten.body as {
      messages: { content: { input_audio: { transcript: string } }[] }[];
    };
    expect(reqBody.messages[0]!.content[0]!.input_audio.transcript).toBe("[REDACTED] audio");
  });

  test("symptom BV-03: hasNonTextResponseOutput ignores vendor extra fields and detects encrypted reasoning", () => {
    expect(
      hasNonTextResponseOutput(
        {
          id: "chatcmpl-1",
          system_fingerprint: "fp_123",
          vendor_metadata: { trace_id: "abc" },
          choices: [{ index: 0, message: { role: "assistant", content: "hello" } }],
        },
        "chat",
      ),
    ).toBe(false);

    expect(
      hasNonTextResponseOutput(
        {
          id: "resp_1",
          output: [{ type: "reasoning", encrypted_content: "gAAAAAB..." }],
        },
        "responses",
      ),
    ).toBe(true);

    expect(
      hasNonTextResponseOutput(
        {
          id: "chatcmpl-2",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "ok",
                reasoning_details: [{ type: "reasoning.encrypted", data: "cipher" }],
              },
            },
          ],
        },
        "chat",
      ),
    ).toBe(true);

    expect(
      messagesStreamCodec.hasNonTextOutput?.("content_block_start", {
        content_block: { type: "redacted_thinking", data: "opaque" },
      }),
    ).toBe(true);
    expect(
      hasNonTextResponseOutput(
        {
          id: "chatcmpl-2",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "ok",
                reasoning_details: [{ type: "reasoning.encrypted", data: "cipher" }],
              },
            },
          ],
        },
        "chat",
      ),
    ).toBe(true);

    expect(
      messagesStreamCodec.hasNonTextOutput?.("content_block_start", {
        content_block: { type: "text", text: "" },
      }),
    ).toBe(false);
    expect(
      geminiStreamCodec.hasNonTextOutput?.("message", {
        candidates: [{ content: { parts: [{ executableCode: { code: "print(1)" } }] } }],
      }),
    ).toBe(true);
    expect(
      geminiStreamCodec.hasNonTextOutput?.("message", {
        candidates: [{ content: { parts: [{ text: "hello" }] } }],
      }),
    ).toBe(false);
  });

  test("symptom EB-12: Bedrock decoder fails closed on corrupt JSON and SSE/Gemini framers propagate trailing flush errors", async () => {
    const bedrockDecoder = getProviderStreamFraming("bedrock_eventstream").createDecoder();
    const corruptFrame = buildBedrockFrame("{not-json");
    const result = bedrockDecoder.read(corruptFrame);
    expect(result.error).toBeInstanceOf(ModelError);

    const parser = new SSEParser(16);
    const oversized = new TextEncoder().encode(`data: ${"x".repeat(64)}`);
    const readRes = parser.read(oversized, true);
    expect(readRes.error).toBeInstanceOf(ModelError);

    const transform = createGeminiJsonArrayStreamTransform();
    const writer = transform.writable.getWriter();
    const reader = transform.readable.getReader();
    const oversizedSse = new TextEncoder().encode(`data: ${"a".repeat(33 * 1024 * 1024)}`);
    let failed = false;
    try {
      await Promise.all([
        (async () => {
          await writer.write(oversizedSse);
          await writer.close();
        })(),
        (async () => {
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
        })(),
      ]);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});
