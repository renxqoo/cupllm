import { expect, test } from "bun:test";
import { createPiiGuard } from "@gateway/providers";
import { forEachSeed } from "../../../../tests/support/random.ts";
import { createStreamResponsePolicy } from "../inference/attempt/response/stream-policy.ts";

const encoder = new TextEncoder();
const secrets = ["4111 1111 1111 1111", "john.smith@example.com", "+44 20 7946 0958"];
const words = ["plain ", "text, ", "中文。", "12 34 56 ", "x"];

const frames = {
  chat: (text: string) => ({ id: "c", choices: [{ index: 0, delta: { content: text } }] }),
  gemini: (text: string) => ({ candidates: [{ content: { role: "model", parts: [{ text }] } }] }),
} as const;

function readText(wire: string): string {
  return [...wire.matchAll(/^data: (\{.*)$/gm)]
    .map(([, data]) => {
      const event = JSON.parse(data!);
      return (
        event.choices?.[0]?.delta?.content ?? event.candidates?.[0]?.content?.parts?.[0]?.text ?? ""
      );
    })
    .join("");
}

for (const protocol of ["chat", "gemini"] as const)
  test(`symptom: a ${protocol} stream leaked secrets that the same complete answer had redacted (seeds 1-300)`, async () => {
    const piiGuard = createPiiGuard({ mode: "redact" });
    await forEachSeed(300, async (random) => {
      const text = `start ${random.times(5, 60, () => (random.chance(0.1) ? `${random.pick(secrets)} ` : random.pick(words))).join("")}`;
      const policy = createStreamResponsePolicy({
        protocol,
        piiGuard,
        piiMode: "redact",
        moderationWebhook: null,
        requestId: "request",
        organizationId: "organization",
        modelPublicId: "model",
      });
      const output: Uint8Array[] = [];
      for (let at = 0; at < text.length;) {
        const size = random.int(1, 12);
        const event = frames[protocol](text.slice(at, at + size));
        output.push(
          ...(await policy.consumeChunk(
            encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
            false,
          )),
        );
        at += size;
      }
      const end =
        protocol === "chat"
          ? { id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
          : { candidates: [{ content: { parts: [] }, finishReason: "STOP" }] };
      output.push(
        ...(await policy.consumeChunk(encoder.encode(`data: ${JSON.stringify(end)}\n\n`), true)),
        ...(await policy.finalize()),
      );
      expect(readText(Buffer.concat(output).toString())).toBe(piiGuard.inspect(text).text);
    });
  });
