import { readPlaygroundDelta } from "@gateway/ai/playground";
import { isStreamEnd, SSEParser } from "../packages/ai/src/protocol/wire/sse.ts";

export function settlementFixture(tokens?: string, interval?: string) {
  const inputTokens = Number(tokens ?? 12);
  const intervalMs = Number(interval ?? 4);
  if (
    !Number.isSafeInteger(inputTokens) ||
    inputTokens < 1 ||
    inputTokens > 1_048_576 ||
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 1 ||
    intervalMs > 3000
  )
    throw new RangeError("Expected 1–1048576 input tokens and 1–3000 ms interval");
  return {
    inputTokens,
    intervalMs,
    prompt: inputTokens === 12 ? "ping" : " a".repeat(inputTokens),
  };
}

export async function readSettlementStream(
  body: ReadableStream<Uint8Array> | null,
  begin: number,
  now = () => performance.now(),
  onFirstToken?: () => void,
) {
  if (!body) throw new Error("Incomplete stream: missing body");
  const parser = new SSEParser();
  const expected = "abcdefgh";
  const intervalsUs: number[] = [];
  let firstTokenUs = 0;
  let previous = begin;
  let received = 0;
  let doneAt: number | undefined;
  for await (const chunk of body) {
    const at = now();
    for (const event of parser.feed(chunk)) {
      if (!event.data) continue;
      if (doneAt !== undefined) throw new Error("Incomplete stream: data after terminator");
      if (isStreamEnd(event)) {
        doneAt = at;
        continue;
      }
      const frame = JSON.parse(event.data);
      if (frame.error || !Array.isArray(frame.choices))
        throw new Error("Incomplete stream: invalid frame");
      const { text } = readPlaygroundDelta("chat", frame);
      if (!text) continue;
      if (text !== expected[received])
        throw new Error("Incomplete stream: unexpected content at " + received);
      const elapsedUs = Math.round((at - previous) * 1000);
      if (received === 0) {
        firstTokenUs = elapsedUs;
        onFirstToken?.();
      } else intervalsUs.push(elapsedUs);
      previous = at;
      received++;
    }
  }
  if (doneAt === undefined || parser.incomplete || received !== expected.length)
    throw new Error(
      "Incomplete stream: " + received + " content events, done=" + (doneAt !== undefined),
    );
  return {
    firstTokenUs,
    intervalsUs,
    lastToDoneUs: Math.round((doneAt - previous) * 1000),
    doneToEofUs: Math.round((now() - doneAt) * 1000),
  };
}
