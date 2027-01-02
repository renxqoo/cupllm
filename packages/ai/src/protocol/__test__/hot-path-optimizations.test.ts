import { describe, expect, spyOn, test } from "bun:test";
import {
  hasExactLiterals,
  numberLiteral,
  parseClientJson,
  parseProviderJson,
  stringifyExact,
} from "../wire/json.ts";
import { replaceResponseText } from "../review/response.ts";
import { isPlainChatMessage } from "../usage/plaintext.ts";
import { SSEParser } from "../wire/sse.ts";
import { encodeSameProtocolEvent } from "../native/stream.ts";
import { createProviderStream } from "../../provider/stream.ts";
import { mergeAdapterOverrides } from "../../provider/declarative.ts";
import type { DeclarativeProviderConfig } from "../../provider/config.ts";

const passthroughConfig: DeclarativeProviderConfig = {
  base_dialect: "passthrough",
  usage_dialect: "openai",
  auth: { scheme: "none" },
  endpoints: { default: { path: "/v1/chat/completions" } },
};

describe("AI-1 exact JSON fast path vs reviver path", () => {
  test("skips JS reviver for common LLM request floats and safe integers", () => {
    const parseSpy = spyOn(JSON, "parse");
    try {
      const payload =
        '{"model":"m1","temperature":0.7,"top_p":0.9,"max_tokens":42,"presence_penalty":-0.5,"seed":1734912345678,"nested":[0.01,1.2,2.5,0]}';
      const clientParsed = parseClientJson(payload) as Record<string, unknown>;
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(parseSpy.mock.calls[0]?.[1]).toBeUndefined();
      expect(hasExactLiterals(clientParsed)).toBe(false);
      expect(clientParsed).toMatchObject({
        temperature: 0.7,
        top_p: 0.9,
        max_tokens: 42,
        presence_penalty: -0.5,
        seed: 1734912345678,
      });

      parseSpy.mockClear();
      const providerParsed = parseProviderJson(payload) as Record<string, unknown>;
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(parseSpy.mock.calls[0]?.[1]).toBeUndefined();
      expect(hasExactLiterals(providerParsed)).toBe(false);
      expect(stringifyExact(providerParsed)).toBe(payload);
    } finally {
      parseSpy.mockRestore();
    }
  });

  test("preserves exact literals and triggers reviver for lossy, formatted, unsafe, and signed-zero numbers", () => {
    const parseSpy = spyOn(JSON, "parse");
    try {
      for (const sample of [
        '{"v":1.00}',
        '{"v":9007199254740993}',
        '{"v":-0}',
        '{"v":1e5}',
        '{"v":0.10}',
        '{"v":0.1234567890123456789}',
        '{"v":1e-09}',
      ]) {
        parseSpy.mockClear();
        parseClientJson(sample);
        expect(parseSpy, sample).toHaveBeenCalledTimes(1);
        expect(typeof parseSpy.mock.calls[0]?.[1], sample).toBe("function");
      }

      const big = parseClientJson('{"id":9007199254740993,"prec":0.1234567890123456789}') as Record<
        string,
        unknown
      >;
      expect(hasExactLiterals(big)).toBe(true);
      expect(numberLiteral(big, "id")).toBe("9007199254740993");
      expect(numberLiteral(big, "prec")).toBe("0.1234567890123456789");
      expect(stringifyExact(big)).toBe('{"id":9007199254740993,"prec":0.1234567890123456789}');

      const sci = parseClientJson('{"eps":1e-9}') as Record<string, unknown>;
      expect(sci.eps).toBe(1e-9);
      expect(stringifyExact(sci)).toBe('{"eps":1e-9}');

      const negZero = parseClientJson('{"z":-0}') as Record<string, unknown>;
      expect(Object.is(negZero.z, -0)).toBe(true);

      const trailing = parseClientJson('{"x":1.00}') as Record<string, unknown>;
      expect(trailing.x).toBe(1);

      parseSpy.mockClear();
      const providerBigExp = parseProviderJson('{"tokens":1e+21}') as Record<string, unknown>;
      expect(typeof parseSpy.mock.calls[0]?.[1]).toBe("function");
      expect(hasExactLiterals(providerBigExp)).toBe(true);
      expect(numberLiteral(providerBigExp, "tokens")).toBe("1e+21");
    } finally {
      parseSpy.mockRestore();
    }
  });

  test.each([
    ["9007199254740993", "9007199254740995", "9007199254740997"],
    ["1.000000000000000001", "90071992547409931234e-17", "18446744073709551617"],
    ["10000000000000001e+1", "0.0000000000000001234567890123456789", "9007199254740993"],
  ] as const)(
    "symptom: replaceResponseText on Responses body drops top-level and nested exact numeric literals when output_text matches source (%s)",
    (created, seq, total) => {
      const raw = `{"id":"resp_1","created_at":${created},"output_text":"secret token","output":[{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"output_text","text":"secret token","seq":${seq}}]}],"usage":{"total_tokens":${total}}}`;
      const parsed = parseProviderJson(raw) as Record<string, unknown>;
      const reviewed = replaceResponseText(
        parsed,
        "responses",
        "answer",
        "secret token",
        "[redacted]",
        "req-1",
      );
      expect(hasExactLiterals(reviewed)).toBe(true);
      expect(numberLiteral(reviewed, "created_at")).toBe(created);
      const serialized = stringifyExact(reviewed);
      expect(serialized).toContain(`"created_at":${created}`);
      expect(serialized).toContain(`"seq":${seq}`);
      expect(serialized).toContain(`"total_tokens":${total}`);
      expect(serialized).toContain('"output_text":"[redacted]"');
      expect(serialized).toContain('"text":"[redacted]"');
      expect(serialized).not.toContain("secret token");
    },
  );

  test("symptom: parseClientJson halves object field budget by counting both colons and commas", () => {
    const pairs = Array.from({ length: 80_000 }, (_, i) => `"k${i}":1`);
    const largeObject = `{${pairs.join(",")}}`;
    const parsed = parseClientJson(largeObject) as Record<string, unknown>;
    expect(parsed.k0).toBe(1);
    expect(parsed.k79999).toBe(1);

    const exactLimitPairs = Array.from({ length: 100_000 }, (_, i) => `"f${i}":1`);
    const exactLimitObject = `{${exactLimitPairs.join(",")}}`;
    expect((parseClientJson(exactLimitObject) as Record<string, unknown>).f99999).toBe(1);

    const overLimitPairs = Array.from({ length: 100_001 }, (_, i) => `"f${i}":1`);
    expect(() => parseClientJson(`{${overLimitPairs.join(",")}}`)).toThrow(/protocol limits/i);

    const overLimitArray = `[${Array.from({ length: 100_002 }, () => "1").join(",")}]`;
    expect(() => parseClientJson(overLimitArray)).toThrow(/protocol limits/i);
  });
});

describe("AI-2 zero-copy multi-line SSE passthrough and fast helpers", () => {
  test("preserves zero-copy wireBytes for Messages and Responses named SSE events and reuses them verbatim", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const messagesRaw =
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\n\n';
    const responsesRaw =
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"world"}\n\n';

    const messagesChunk = encoder.encode(messagesRaw);
    const messagesEvents = new SSEParser().feed(messagesChunk, true);
    expect(messagesEvents).toHaveLength(1);
    const msgEv = messagesEvents[0]!;
    expect(msgEv.event).toBe("content_block_delta");
    expect(msgEv.wireBytes).toBeInstanceOf(Uint8Array);
    expect(decoder.decode(msgEv.wireBytes)).toBe(messagesRaw);
    const msgOut = encodeSameProtocolEvent(
      "messages",
      "m1",
      false,
      msgEv,
      JSON.parse(msgEv.data) as Record<string, unknown>,
    );
    expect(msgOut).toBe(msgEv.wireBytes);

    const responsesChunk = encoder.encode(responsesRaw);
    const responsesEvents = new SSEParser().feed(responsesChunk, true);
    expect(responsesEvents).toHaveLength(1);
    const respEv = responsesEvents[0]!;
    expect(respEv.event).toBe("response.output_text.delta");
    expect(respEv.wireBytes).toBeInstanceOf(Uint8Array);
    expect(decoder.decode(respEv.wireBytes)).toBe(responsesRaw);
    const respOut = encodeSameProtocolEvent(
      "responses",
      "m1",
      false,
      respEv,
      JSON.parse(respEv.data) as Record<string, unknown>,
    );
    expect(respOut).toBe(respEv.wireBytes);
  });

  test("falls back to canonical encoding when wire contains comments, ids, CRLF, or rewritten model", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const commented = new SSEParser().feed(
      encoder.encode(
        'event: content_block_delta\n: hidden\ndata: {"type":"content_block_delta"}\n\n',
      ),
      true,
    )[0]!;
    expect(commented.wireBytes).toBeInstanceOf(Uint8Array);
    const cleaned = encodeSameProtocolEvent(
      "messages",
      "m1",
      false,
      commented,
      JSON.parse(commented.data) as Record<string, unknown>,
    )!;
    expect(decoder.decode(cleaned)).toBe(
      'event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n',
    );

    const withId = new SSEParser().feed(
      encoder.encode('event: response.output_text.delta\ndata: {"delta":"a"}\nid: 99\n\n'),
      true,
    )[0]!;
    const cleanedId = encodeSameProtocolEvent(
      "responses",
      "m1",
      false,
      withId,
      JSON.parse(withId.data) as Record<string, unknown>,
    )!;
    expect(decoder.decode(cleanedId)).toBe(
      'event: response.output_text.delta\ndata: {"delta":"a"}\n\n',
    );

    const crlf = new SSEParser().feed(
      encoder.encode('event: content_block_delta\r\ndata: {"delta":"a"}\r\n\r\n'),
      true,
    )[0]!;
    expect(crlf.wireBytes).toBeUndefined();
    const cleanedCrlf = encodeSameProtocolEvent(
      "messages",
      "m1",
      false,
      crlf,
      JSON.parse(crlf.data) as Record<string, unknown>,
    )!;
    expect(decoder.decode(cleanedCrlf)).toBe('event: content_block_delta\ndata: {"delta":"a"}\n\n');

    const emptyEvent = new SSEParser().feed(
      encoder.encode('event:\ndata: {"delta":"a"}\n\n'),
      true,
    )[0]!;
    const cleanedEmpty = encodeSameProtocolEvent(
      "messages",
      "m1",
      false,
      emptyEvent,
      JSON.parse(emptyEvent.data) as Record<string, unknown>,
    )!;
    expect(decoder.decode(cleanedEmpty)).toBe('data: {"delta":"a"}\n\n');
  });

  test("isPlainChatMessage validates own properties without allocating", () => {
    expect(isPlainChatMessage({})).toBe(true);
    expect(isPlainChatMessage({ role: "assistant", content: "hi", refusal: null })).toBe(true);
    expect(isPlainChatMessage({ content: null })).toBe(true);
    expect(isPlainChatMessage({ role: "user", content: "hi" })).toBe(false);
    expect(isPlainChatMessage({ content: [{ type: "text", text: "hi" }] })).toBe(false);
    expect(isPlainChatMessage({ refusal: "blocked" })).toBe(false);
    expect(isPlainChatMessage({ tool_calls: [] })).toBe(false);

    const proto = { extra: "ignored" };
    const inherited = Object.assign(Object.create(proto) as Record<string, unknown>, {
      role: "assistant",
      content: "ok",
    });
    expect(isPlainChatMessage(inherited)).toBe(true);

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.role = "assistant";
    nullProto.content = "ok";
    expect(isPlainChatMessage(nullProto)).toBe(true);
    nullProto.extra = 1;
    expect(isPlainChatMessage(nullProto)).toBe(false);
  });

  test("createProviderStream parses each SSE JSON frame at most once with or without observeResponse", () => {
    const parseSpy = spyOn(JSON, "parse");
    try {
      const overrides = mergeAdapterOverrides(passthroughConfig, {});
      const data = JSON.stringify({
        id: "chatcmpl-1",
        choices: [{ index: 0, delta: { content: "hi" } }],
      });
      const event = { event: "message", id: "", data, wire: `data: ${data}\n\n` };

      const withoutObserve = createProviderStream({
        source: "chat",
        target: "chat",
        usageDialect: "openai",
        model: "m1",
        overrides,
        upstreamStatus: 200,
        includeChatUsage: false,
      });
      parseSpy.mockClear();
      withoutObserve.consume(event, false);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const observedIds: unknown[] = [];
      const withObserve = createProviderStream({
        source: "chat",
        target: "chat",
        usageDialect: "openai",
        model: "m1",
        overrides,
        upstreamStatus: 200,
        includeChatUsage: false,
        observeResponse: (body) => {
          observedIds.push(body?.id);
        },
      });
      parseSpy.mockClear();
      withObserve.consume(event, false);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(observedIds).toEqual(["chatcmpl-1"]);
    } finally {
      parseSpy.mockRestore();
    }
  });
});

test.each([1, 2, 100, 1000])(
  "property: the first element of each of %i nested arrays counts toward the client JSON budget",
  (groups) => {
    const payload = (count: number) => {
      const row = "[" + "1,".repeat(Math.floor(count / groups) - 1) + "1]";
      return "[" + Array(groups).fill(row).join(",") + "]";
    };
    const atLimit = payload(100_000 - groups);
    const overLimit = atLimit.slice(0, -2) + ",1]]";
    expect((parseClientJson(atLimit) as number[][]).flat()).toHaveLength(100_000 - groups);
    expect(() => parseClientJson(overLimit)).toThrow(
      expect.objectContaining({ code: "invalid_request" }),
    );
  },
);
