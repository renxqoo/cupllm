import { expect, test } from "bun:test";
import { createRandom, type Random } from "../../../../../tests/support/random.ts";
import {
  randomAnswer,
  readStreamAnswer,
  readUnaryAnswer,
  streamAnswer,
  unaryAnswer,
} from "../../../../../tests/support/protocol-answers.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import { decodeResponse, encodeResponse } from "../convert/response.ts";
import { StreamTranslator } from "../convert/stream.ts";
import { SSEParser } from "../wire/sse.ts";

const protocols: readonly Protocol[] = ["chat", "responses", "messages", "gemini"];
const dialects = {
  chat: "openai",
  responses: "openai",
  messages: "anthropic",
  gemini: "gemini",
} as const;
const pairs = protocols.flatMap((source) => protocols.map((target) => [source, target] as const));
const reasoningPath = (source: Protocol) => (source === "chat" ? ["reasoning_content"] : undefined);

function translate(random: Random, source: Protocol, target: Protocol, wire: Buffer) {
  const path = reasoningPath(source);
  const translator = new StreamTranslator(source, target, dialects[source], "m", {
    includeChatUsage: true,
    ...(path ? { reasoningPath: path } : {}),
  });
  const parser = new SSEParser();
  const chunks: Uint8Array[] = [];
  for (let start = 0; start < wire.length;) {
    const end = start + random.int(1, 400);
    for (const event of parser.feed(wire.subarray(start, end), end >= wire.length))
      chunks.push(...translator.consume(event).chunks);
    start = end;
  }
  chunks.push(...translator.finalize());
  return { chunks, usage: translator.usage };
}

test.each(pairs)(
  "property: a %s answer reaches a %s client with the same content, usage and finish streamed or whole",
  (source, target) => {
    for (let seed = 1; seed <= 150; seed++) {
      const random = createRandom(seed);
      const answer = randomAnswer(random, source);
      const context = `seed ${seed}: ${JSON.stringify(answer)}`;
      const body = unaryAnswer(source, answer);
      const decoded = decodeResponse(
        body,
        source,
        dialects[source],
        undefined,
        reasoningPath(source),
      );
      const whole = readUnaryAnswer(
        target,
        source === target ? body : encodeResponse(decoded, target, "m"),
      );
      const { chunks, usage } = translate(
        random,
        source,
        target,
        streamAnswer(random, source, answer),
      );
      expect(readStreamAnswer(target, chunks), context).toEqual(whole);

      const { input, cached, output, reasoning } = answer.tokens;
      expect(whole.usage, context).toEqual({ input: input + cached, cached, output });
      expect(
        BigInt(usage?.input_tokens ?? 0) + BigInt(usage?.cached_input_tokens ?? 0),
        context,
      ).toBe(BigInt(input + cached));
      expect(usage?.output_tokens, context).toBe(String(output));
      expect(BigInt(usage?.reasoning_tokens ?? 0), context).toBe(BigInt(reasoning));
    }
  },
);
