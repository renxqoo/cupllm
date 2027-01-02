import { expect, test } from "bun:test";
import { emptyOverrides } from "../../../../tests/support/provider-stream.ts";
import { createProviderStream } from "../index.ts";
import { RepairingSseDecoder } from "../provider/sse-repair.ts";
import { getProviderStreamFraming } from "../provider/stream-framing.ts";
import { SSEParser } from "../protocol/wire/sse.ts";

const encode = (text: string) => new TextEncoder().encode(text);

test("symptom: events separated by one line break were withheld until the stream ended", () => {
  const decoder = getProviderStreamFraming("sse").createDecoder();
  expect(decoder.feed(encode('event: a\ndata: {"n":1}\n'))).toEqual([]);
  const [first] = decoder.feed(encode('event: b\ndata: {"n":2}\n'));
  expect(first).toMatchObject({ event: "a", data: '{"n":1}' });
  expect(decoder.feed(new Uint8Array(), true)).toMatchObject([{ event: "b", data: '{"n":2}' }]);
});

test("an event name after its data stays with that data", () => {
  const decoder = getProviderStreamFraming("sse").createDecoder();
  expect(decoder.feed(encode('data: {"n":1}\nevent: late\n\n'))).toMatchObject([
    { event: "late", data: '{"n":1}' },
  ]);
});

test("an object laid out over several data lines is one event", () => {
  const decoder = getProviderStreamFraming("sse").createDecoder();
  const events = decoder.feed(
    encode('data: {"a":\ndata: {"b":1}\ndata: ,"c":\ndata: {"d":2}}\n\n'),
  );
  expect(events.map(({ data }) => JSON.parse(data))).toEqual([{ a: { b: 1 }, c: { d: 2 } }]);
});

test("symptom: truncated SSE JSON frame ending with closing brace and concatenated JSON objects bypass RepairingSseDecoder", () => {
  const decoder = getProviderStreamFraming("sse").createDecoder();
  const firstBatch = decoder.feed(
    encode('data: {"choices":[{"index":0,"delta":{"content":"hi"}}\n\n'),
  );
  expect(firstBatch).toEqual([]);
  expect(decoder.incomplete).toBe(true);
  const repaired = decoder.feed(encode("data: ]}\n\n"), true);
  expect(repaired).toHaveLength(1);
  expect(repaired[0]?.repaired).toBe(true);
  expect(JSON.parse(repaired[0]!.data)).toEqual({
    choices: [{ index: 0, delta: { content: "hi" } }],
  });

  const concatDecoder = getProviderStreamFraming("sse").createDecoder();
  const concatBatch = concatDecoder.feed(encode('data: {"a":1}{"b":2}\n\n'));
  expect(concatBatch).toEqual([]);
  expect(concatDecoder.incomplete).toBe(true);

  const escapedDecoder = getProviderStreamFraming("sse").createDecoder();
  const escaped = escapedDecoder.feed(
    encode('data: {"text":"escaped \\" quote and } brace","slash":"end\\\\"}\n\n'),
    true,
  );
  expect(escaped).toHaveLength(1);
  expect(escaped[0]?.repaired).toBeUndefined();
  expect(JSON.parse(escaped[0]!.data)).toEqual({
    text: 'escaped " quote and } brace',
    slash: "end\\",
  });
});

test("property: nested incomplete objects in adjacent SSE fragments retain the answer exactly once", () => {
  for (const text of ["hello", "好🌍", "}", 'a"b']) {
    const parts = ['{"choices":[', '{"delta":', '{"content":', JSON.stringify(text) + "}}]}"];
    const bytes = encode(parts.map((part) => `data: ${part}\n\n`).join("") + "data: [DONE]\n\n");
    for (let cut = 0; cut <= bytes.length; cut++) {
      const decoder = getProviderStreamFraming("sse").createDecoder();
      const events = [
        ...decoder.feed(bytes.subarray(0, cut)),
        ...decoder.feed(bytes.subarray(cut), true),
      ];
      expect(
        events.map(({ data }) => data),
        `cut=${cut}`,
      ).toEqual([JSON.stringify({ choices: [{ delta: { content: text } }] }), "[DONE]"]);
    }
  }
});

test.each([
  ["fragmented", ["{bad", '{"choices":[', '{"index":0,"delta":{"content":"好🌍"}}]}']],
  ["space-prefixed", ['{"unfinished":', ' {"choices":[{"index":0,"delta":{"content":"好🌍"}}]}']],
  ["nested", ['{"unfinished":', '{"choices":[', '{"index":0,"delta":', '{"content":"好🌍"}}]}']],
  ["repeated damage", ["{bad", "{bad", '{"choices":[', '{"index":0,"delta":{"content":"好🌍"}}]}']],
] as const)("Chat to Responses cannot lose the answer after corrupt SSE data (%s)", (_, parts) => {
  const frames = [
    ...parts,
    '{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    "[DONE]",
  ];
  const bytes = encode(frames.map((part) => `data: ${part}\n\n`).join(""));
  for (let cut = 0; cut <= bytes.length; cut++) {
    const decoder = getProviderStreamFraming("sse").createDecoder();
    const stream = createProviderStream({
      source: "chat",
      target: "responses",
      usageDialect: "openai",
      model: "m",
      overrides: emptyOverrides,
      upstreamStatus: 200,
      includeChatUsage: false,
    });
    const input = [
      ...decoder.feed(bytes.subarray(0, cut)),
      ...decoder.feed(bytes.subarray(cut), true),
    ];
    const chunks = input.flatMap((event) => stream.consume(event, true).chunks);
    stream.assertComplete();
    chunks.push(...stream.finalize(() => stream.billingEvidence().usage));
    const events = new SSEParser().feed(Buffer.concat(chunks), true);
    const deltas = events.filter((event) => event.event === "response.output_text.delta");
    expect(
      deltas.map(({ data }) => JSON.parse(data).delta),
      `cut=${cut}`,
    ).toEqual(["好🌍"]);
    expect(events.at(-1)?.event).toBe("response.completed");
  }
});

test("a damaged prefix cannot consume the byte budget of the next complete SSE payload", () => {
  const data = '{"text":"好🌍"}';
  const decoder = new RepairingSseDecoder(encode(`data: ${data}\n\n`).length);
  const events = decoder.feed(
    encode('data: {"unfinished":\n\ndata: {"text":\n\ndata: "好🌍"}\n\n'),
    true,
  );
  expect(events.map((event) => event.data)).toEqual(['{"unfinished":', data]);
});

test("successive split answers after a truncated event survive through EOF without a sentinel", () => {
  const decoder = getProviderStreamFraming("sse").createDecoder();
  const parts = ['{"broken":', '{"text":', '"first"}', ' {"text":', '"second"}'];
  const events = decoder.feed(encode(parts.map((part) => `data: ${part}\n\n`).join("")), true);
  expect(events.slice(1).map(({ data }) => JSON.parse(data))).toEqual([
    { text: "first" },
    { text: "second" },
  ]);
});

test("property: repairing fragments cannot produce an oversized UTF-8 event or lose a following answer", () => {
  for (const text of ["a", "界", "🌍"]) {
    const part = text.repeat(16);
    const data = JSON.stringify({ text: part + part });
    const bytes = encode(
      `data: {"text":"${part}\n\ndata: ${part}"}\n\ndata: {"ok":1}\n\ndata: [DONE]\n\n`,
    );
    const size = encode(`data: ${data}\n\n`).length;
    for (const spare of [-1, 0, 1]) {
      for (let cut = 0; cut <= bytes.length; cut++) {
        const decoder = new RepairingSseDecoder(size + spare);
        const events = [
          ...decoder.feed(bytes.subarray(0, cut)),
          ...decoder.feed(bytes.subarray(cut), true),
        ];
        const label = JSON.stringify({ text, cut, spare });
        expect(
          events.filter((event) => event.repaired).map((event) => event.data),
          label,
        ).toEqual(spare < 0 ? [] : [data]);
        expect(
          events.slice(-2).map((event) => event.data),
          label,
        ).toEqual(['{"ok":1}', "[DONE]"]);
      }
    }
  }
});
