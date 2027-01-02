import { expect, test } from "bun:test";
import { emptyOverrides, frame } from "../../../../../tests/support/provider-stream.ts";
import { createProviderStream } from "../../index.ts";
import { SSEParser } from "../wire/sse.ts";

type Source = "responses" | "chat" | "messages";
const item = { type: "function_call", id: "fc", call_id: "c", name: "read", arguments: "" };

function open(source: Source, target: Source | "gemini", eager = true) {
  const stream = createProviderStream({
    source,
    target,
    model: "m",
    usageDialect: source === "messages" ? "anthropic" : "openai",
    overrides: emptyOverrides,
    upstreamStatus: 200,
    includeChatUsage: false,
    eagerInputTools: new Set(eager ? ["read"] : []),
    maxAggregateBytes: 128,
  });
  const parser = new SSEParser();
  function parse(chunks: Uint8Array[]) {
    return parser
      .feed(Buffer.concat(chunks))
      .map(({ data }) => {
        if (data === "[DONE]") return "";
        const event = JSON.parse(data);
        if (target === "responses")
          return event.type === "response.function_call_arguments.delta" ? event.delta : "";
        return (
          event.choices?.[0]?.delta?.tool_calls?.[0]?.function.arguments ??
          event.delta?.partial_json ??
          ""
        );
      })
      .join("");
  }
  const send = (body: Record<string, unknown>) => parse(stream.consume(frame(body), true).chunks);
  const chat = (fn: object) =>
    send({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "c", type: "function", function: fn }] },
        },
      ],
    });
  return {
    stream,
    send,
    start() {
      if (source === "responses")
        return send({ type: "response.output_item.added", output_index: 0, item });
      if (source === "chat") return chat({ name: "read", arguments: "" });
      return send({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "c", name: "read", input: {} },
      });
    },
    append(delta: string) {
      if (source === "responses")
        return send({ type: "response.function_call_arguments.delta", item_id: "fc", delta });
      if (source === "chat") return chat({ arguments: delta });
      return send({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: delta },
      });
    },
    end(args: string) {
      const result = { ...item, arguments: args };
      return (
        send({ type: "response.output_item.done", item: result }) +
        send({ type: "response.completed", response: { status: "completed", output: [result] } }) +
        parse(stream.finalize())
      );
    },
  };
}

for (const [source, target] of [
  ["responses", "responses"],
  ["responses", "chat"],
  ["responses", "messages"],
  ["chat", "messages"],
  ["messages", "chat"],
] as const) {
  test(`property: ${source} to ${target} delivers each tool fragment immediately after the argument exceeds the retention budget`, () => {
    for (const width of [1, 7, 31, 73]) {
      const s = open(source, target);
      expect(s.start()).toBe("");
      const args = '{"x":"' + "a".repeat(512) + '"}';
      for (let i = 0; i < args.length; i += width) {
        const piece = args.slice(i, i + width);
        expect(s.append(piece), `width=${width} offset=${i}`).toBe(piece);
        expect(s.stream.observedOutput.asciiChars).toBe(4 + i + piece.length);
      }
      if (source === "responses") expect(s.end(args)).toBe("");
      for (const stats of [s.stream.observedOutput, s.stream.targetOutput]) {
        expect(stats.asciiChars).toBe(4 + args.length);
        expect(stats.reservedTokens).toBe(2 + 7 + 1.5 + 512 * 0.75);
      }
    }
  });
}

test("property: an argument snapshot adds only the missing suffix after long split Unicode deltas", () => {
  for (const width of [1, 5, 11, 28]) {
    const args = JSON.stringify({ q: "🌍街a".repeat(84) });
    for (const target of ["chat", "messages"] as const) {
      const s = open("responses", target);
      s.start();
      const end = args.length - width;
      let written = "";
      for (let i = 0; i < end; i += width)
        written += s.append(args.slice(i, Math.min(end, i + width)));
      written += s.send({
        type: "response.function_call_arguments.done",
        item_id: "fc",
        arguments: args,
      });
      expect(written + s.end(args)).toBe(args);
      expect(s.stream.observedOutput.nonAsciiChars).toBe(252);
      expect(s.stream.targetOutput.reservedTokens).toBe(s.stream.observedOutput.reservedTokens);
    }
  }
});

test("property: delayed tool names retain at most the UTF-8 budget and release the prefix once", () => {
  for (const token of ["x", "é", "街", "🌏"]) {
    const prefix = token.repeat(Math.floor(96 / Buffer.byteLength(token)));
    for (const overflow of [false, true]) {
      const s = open("responses", "chat");
      expect(s.append(prefix)).toBe("");
      if (overflow)
        expect(() => s.append(token)).toThrow(
          expect.objectContaining({ code: "conversion_limit" }),
        );
      else expect(s.start()).toBe(prefix);
    }
  }
});

test("property: tools requiring complete argument conversion still reject excessive retained arguments", () => {
  for (const target of ["messages", "gemini", "responses"] as const) {
    const s = open(target === "responses" ? "chat" : "responses", target, false);
    s.start();
    expect(() => {
      for (let i = 0; i < 8; i++) s.append("x".repeat(32));
    }).toThrow(expect.objectContaining({ code: "conversion_limit" }));
  }
});

test("property: paired surrogates split across pending arguments occupy four UTF-8 bytes even at capacity", () => {
  for (const width of [1, 3, 7, 48]) {
    const call = open("responses", "chat");
    const arg = "🌏".repeat(24);
    for (let i = 0; i < arg.length; i += width)
      expect(call.append(arg.slice(i, i + width))).toBe("");
    expect(call.start()).toBe(arg);
    const held = open("chat", "responses");
    held.start();
    const stored = arg + ".".repeat(27);
    for (let i = 0; i < stored.length; i += width) held.append(stored.slice(i, i + width));
    expect(() => held.append("x")).toThrow(expect.objectContaining({ code: "conversion_limit" }));
  }
});

for (const [source, target] of [
  ["chat", "messages"],
  ["responses", "chat"],
  ["messages", "chat"],
] as const) {
  test(`property: the first pass-through ${source} tool fragment for ${target} can fill a legal event even with a smaller retention limit`, () => {
    for (const width of [64, 124, 128, 188]) {
      const s = open(source, target);
      s.start();
      const args = JSON.stringify({ a: "x".repeat(180) });
      for (let i = 0; i < args.length; i += width) {
        const delta = args.slice(i, i + width);
        expect(s.append(delta)).toBe(delta);
      }
      expect(s.stream.targetOutput.asciiChars).toBe(192);
    }
  });
}

test("property: queued text and tool arguments share a single retained budget in either arrival order", () => {
  for (const first of ["text", "args"]) {
    for (const n of [9, 10, 110]) {
      const s = open("chat", "messages", false);
      s.start();
      const feed = () => {
        const text = () => s.send({ choices: [{ index: 0, delta: { content: "b".repeat(50) } }] });
        if (first === "text") text();
        s.append(JSON.stringify({ a: "z".repeat(n - 8) }));
        if (first === "args") text();
      };
      if (n === 9) feed();
      else expect(feed, first).toThrow(expect.objectContaining({ code: "conversion_limit" }));
    }
  }
});

test("property: a surrogate split cannot inflate retained text behind a pending tool", () => {
  const value = "b".repeat(53) + "🌏";
  for (let k = 0; k <= value.length; k++) {
    const s = open("chat", "messages", false);
    s.start();
    s.append("{}");
    for (const content of [value.slice(0, k), value.slice(k)]) {
      if (content) s.send({ choices: [{ index: 0, delta: { content } }] });
    }
    expect(() => s.send({ choices: [{ index: 0, delta: { content: "x" } }] }), String(k)).toThrow(
      expect.objectContaining({ code: "conversion_limit" }),
    );
  }
});

for (const type of ["web_search_call", "code_interpreter_call"]) {
  test(`property: deferred ${type} content cannot escape the retained tool budget`, () => {
    for (const length of [4, 128, 1024]) {
      const s = open("responses", "messages", false);
      s.start();
      s.append("{}");
      const text = "x".repeat(length);
      const detail =
        type === "web_search_call"
          ? { action: { type: "search", query: text } }
          : { code: text, outputs: [] };
      const feed = () =>
        s.send({
          type: "response.output_item.done",
          output_index: 1,
          item: { type, id: "o", status: "completed", ...detail },
        });
      if (length === 4) expect(feed()).toBe("");
      else expect(feed).toThrow(expect.objectContaining({ code: "conversion_limit" }));
    }
  });
}
