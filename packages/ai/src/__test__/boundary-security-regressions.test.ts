import { describe, expect, test } from "bun:test";
import { inspectMeteredRequestSignals } from "../metering-attrs.ts";
import { extractRequestPricingMetrics } from "../index.ts";
import { responsesStreamCodec } from "../protocol/responses/stream-codec.ts";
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
    for (const file_id of [null, "", "  ", "files/known", undefined]) {
      const responsesTokens = reserveRequestTokens("responses", {
        model: "gpt-5",
        input: [
          {
            role: "user",
            content: [{ type: "input_file", file_id, file_url: "https://example.com/a.pdf" }],
          },
        ],
      });
      expect(responsesTokens).toBeGreaterThanOrEqual(4096n);

      const chatTokens = reserveRequestTokens("chat", {
        model: "gpt-5",
        messages: [
          {
            role: "user",
            content: [{ type: "file", file: { file_id, file_url: "https://example.com/b.pdf" } }],
          },
        ],
      });
      expect(chatTokens).toBeGreaterThanOrEqual(4096n);
    }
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
    for (const length of [1, 119, 120, 121, 500]) {
      for (const tool_choice of ["none", "auto", undefined]) {
        const effort = "x".repeat(length);
        const signals = inspectMeteredRequestSignals(
          {
            model: "gpt-5",
            tool_choice,
            web_search_options: { search_context_size: "medium" },
            reasoning_effort: effort,
            messages: [{ role: "user", content: "hi" }],
          },
          "chat",
        );
        expect(signals.hostedTools.has("web_search_calls")).toBe(true);
        expect(signals.attrs?.reasoning_effort).toBe(length <= 120 ? effort : undefined);
      }
    }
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

  function rejectMetrics(operation: "images" | "videos", body: Record<string, unknown>) {
    try {
      extractRequestPricingMetrics(operation, body);
    } catch (error) {
      expect(error, JSON.stringify(body)).toBeInstanceOf(ModelError);
      expect(error, JSON.stringify(body)).toMatchObject({ status: 400, code: "invalid_request" });
      return;
    }
    throw new Error("Accepted invalid pricing metrics: " + JSON.stringify(body));
  }

  for (const [field, max] of [
    ["steps", 10_000],
    ["num_inference_steps", 10_000],
    ["n", 1000],
    ["width", 65_536],
    ["height", 65_536],
    ["fps", 240],
  ] as const) {
    test(
      "BV-06 pricing rejects malformed and out-of-range " + field + " without falling back",
      () => {
        const operation = field === "fps" ? "videos" : "images";
        const metric = field === "num_inference_steps" ? "steps" : field;
        for (const valid of [1, max]) {
          for (const value of [valid, String(valid)])
            expect(extractRequestPricingMetrics(operation, { [field]: value })[metric]).toBe(
              String(valid),
            );
        }
        for (const value of [0, -10, 1.5, max + 1, "0", "1.5", String(max + 1), ""])
          rejectMetrics(operation, { [field]: value });
      },
    );
  }

  test("BV-06 an invalid or contradictory steps alias cannot be hidden by a valid one", () => {
    for (const steps of [1, 50, 10_000]) {
      expect(
        extractRequestPricingMetrics("images", { steps, num_inference_steps: String(steps) }).steps,
      ).toBe(String(steps));
      for (const other of [0, 1.5, steps === 1 ? 2 : steps - 1]) {
        rejectMetrics("images", { steps, num_inference_steps: other });
        rejectMetrics("images", { steps: other, num_inference_steps: steps });
      }
    }
  });

  for (const operation of ["images", "videos"] as const)
    test("BV-06 " + operation + " size must agree with each explicit dimension", () => {
      expect(extractRequestPricingMetrics(operation, { size: "auto", n: 2 }).n).toBe("2");
      for (const size of ["1024x1024x99", "1000000x1000000", "65537x1", "1x65537", "0x1", "1x0"])
        rejectMetrics(operation, { size });
      for (const separator of ["x", "X", "*"]) {
        const size = "511" + separator + "1024";
        expect(
          extractRequestPricingMetrics(operation, { size, width: 511, height: "1024" }),
        ).toMatchObject({ width: "511", height: "1024" });
        rejectMetrics(operation, { size, width: 512 });
        rejectMetrics(operation, { size, height: 1023 });
      }
    });

  test("BV-14 an over-budget file URI fails explicitly instead of losing its ownership check", () => {
    const refs = (fileUri: string) =>
      collectFileReferences({ contents: [{ parts: [{ fileData: { fileUri } }] }] });
    const started = performance.now();
    let path = "v1/files/doc";
    for (let depth = 0; depth <= 60; depth++) {
      const uri = "https://example.com/" + path;
      if (depth <= 4) expect(refs(uri)).toEqual([{ id: "files/doc", readByModel: true }]);
      else expect(() => refs(uri)).toThrow(ModelError);
      path = encodeURIComponent(path);
    }
    const base = "https://example.com/v1/files/doc?q=";
    expect(refs(base.padEnd(8192, "a"))).toEqual([{ id: "files/doc", readByModel: true }]);
    for (const uri of [
      base.padEnd(8193, "a"),
      base + "界".repeat(3000),
      "https://example.com/v1/files/" + "a".repeat(9000),
    ]) {
      expect(() => refs(uri)).toThrow(ModelError);
    }
    expect(performance.now() - started).toBeLessThan(200);
  });

  for (const operation of ["responses", "chat"] as const) {
    test(`BV-13 edited ${operation} citations never replace following answer text`, () => {
      for (const title of ["TITLE", "来源", "📚 Long reference"]) {
        const original =
          operation === "responses"
            ? {
                output: [
                  {
                    type: "message",
                    content: [
                      { type: "output_text", text: "secret", annotations: [{ title }] },
                      { type: "output_text", text: "OK" },
                    ],
                  },
                ],
              }
            : {
                choices: [
                  {
                    message: {
                      content: "secret",
                      annotations: [{ url_citation: { title } }],
                      refusal: "OK",
                    },
                  },
                ],
              };
        const source = extractResponseText(original, operation, "answer");
        expect(source).toBe("secret" + title + "OK");
        const result = replaceResponseText(
          original,
          operation,
          "answer",
          source,
          source.replace("secret", "[MASK]"),
          "r",
        );
        expect(extractResponseText(result, operation, "answer")).toBe("[MASK]OK");
      }
    });
  }

  test("symptom BV-23: playgroundImageUrls allows only http/https and base64 raster data URIs", () => {
    for (const scheme of ["data", "DATA", "Data"]) {
      for (const mime of ["png", "jpeg", "gif", "webp", "svg+xml", "html"]) {
        const url = `${scheme}:image/${mime};base64,YWJj`;
        expect(playgroundImageUrls({ data: [{ url }] })).toEqual(
          mime === "svg+xml" || mime === "html" ? [] : [url],
        );
      }
    }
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
    for (const text of ["secret text", "隐私 🌎", "line one\nline two"]) {
      const encoded = Buffer.from(text).toString("base64");
      for (let split = 1; split < encoded.length; split++) {
        const value = `DATA:TEXT/PLAIN;CHARSET=UTF-8;BASE64,${encoded.slice(0, split)} \n${encoded.slice(split)}`;
        expect(readInlineText(value)?.text).toBe(text);
      }
      expect(readInlineText("data:text/plain," + encodeURIComponent(text))?.text).toBe(text);
    }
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

  for (const [item, evidence] of [
    [{ type: "code_interpreter_call", status: "in_progress" }, false],
    [{ type: "code_interpreter_call", code: "print(1)" }, true],
    [{ type: "code_interpreter_call", outputs: [{ type: "logs", logs: "result" }] }, true],
    [{ type: "custom_tool_call", name: "patch", input: "change" }, true],
    [{ type: "tool_search_call", execution: "client", call_id: "call-1" }, true],
    [{ type: "reasoning", encrypted_content: "opaque" }, true],
    [{ type: "reasoning", encrypted_content: "" }, false],
    [{ type: "image_generation_call", result: "image" }, true],
    [{ type: "vendor", metadata: "trace" }, false],
  ] as const) {
    test(`BV-03 Responses evidence agrees across unary and streaming for ${JSON.stringify(item)}`, () => {
      const response = { output: [item] };
      expect(hasNonTextResponseOutput(response, "responses")).toBe(evidence);
      for (const type of ["response.completed", "response.incomplete"]) {
        expect(responsesStreamCodec.hasNonTextOutput(type, { response })).toBe(evidence);
      }
      for (const type of ["response.output_item.added", "response.output_item.done"]) {
        expect(responsesStreamCodec.hasNonTextOutput(type, { item })).toBe(evidence);
      }
    });
  }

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
      messagesStreamCodec.hasNonTextOutput("content_block_start", {
        content_block: { type: "redacted_thinking", data: "opaque" },
      }),
    ).toBe(true);
    expect(
      messagesStreamCodec.hasNonTextOutput("content_block_start", {
        content_block: { type: "text", text: "" },
      }),
    ).toBe(false);
    expect(
      geminiStreamCodec.hasNonTextOutput("message", {
        candidates: [{ content: { parts: [{ executableCode: { code: "print(1)" } }] } }],
      }),
    ).toBe(true);
    expect(
      geminiStreamCodec.hasNonTextOutput("message", {
        candidates: [{ content: { parts: [{ text: "hello" }] } }],
      }),
    ).toBe(false);
  });

  test("symptom EB-12: Bedrock decoder fails closed on corrupt JSON and SSE/Gemini framers propagate trailing flush errors", async () => {
    const corruptFrame = buildBedrockFrame("{not-json");
    for (let i = 0; i < corruptFrame.length; i++) {
      const bedrockDecoder = getProviderStreamFraming("bedrock_eventstream").createDecoder();
      expect(bedrockDecoder.read(corruptFrame.subarray(0, i)).error).toBeUndefined();
      expect(bedrockDecoder.read(corruptFrame.subarray(i)).error).toBeInstanceOf(ModelError);
    }
    const oversized = new TextEncoder().encode(`data: ${"x".repeat(64)}`);
    for (let i = 0; i <= oversized.length; i++) {
      const parser = new SSEParser(16);
      const error =
        parser.read(oversized.subarray(0, i), false).error ??
        parser.read(oversized.subarray(i), true).error;
      expect(error).toBeInstanceOf(ModelError);
      expect(error?.code).toBe("invalid_upstream");
    }

    const transform = createGeminiJsonArrayStreamTransform();
    const writer = transform.writable.getWriter();
    const reader = transform.readable.getReader();
    const oversizedSse = new TextEncoder().encode(`data: ${"a".repeat(33 * 1024 * 1024)}`);
    const results = await Promise.allSettled([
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
    for (const outcome of results) {
      expect(outcome).toMatchObject({ status: "rejected", reason: { code: "invalid_upstream" } });
    }
    writer.releaseLock();
    reader.releaseLock();
  });
});
