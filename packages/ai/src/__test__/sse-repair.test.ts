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
