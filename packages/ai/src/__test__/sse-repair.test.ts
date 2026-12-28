import { expect, test } from "bun:test";
import { getProviderStreamFraming } from "../provider/stream-framing.ts";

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
