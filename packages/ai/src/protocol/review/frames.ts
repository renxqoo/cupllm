import { optionalObject } from "../../values/errors.ts";
import { copyExact } from "../wire/json.ts";
import { encodeSSE } from "../wire/sse.ts";
import { withoutGeminiSourceText } from "./response.ts";

type ObjectValue = Record<string, unknown>;

export function messagesText(index: number, text: string): Uint8Array {
  return encodeSSE(
    { type: "content_block_delta", index, delta: { type: "text_delta", text } },
    "content_block_delta",
  );
}

export function choiceFrame(
  body: ObjectValue,
  choice: ObjectValue,
  output: ObjectValue,
): Uint8Array {
  const part = copyExact(choice, { ...choice, ...output, finish_reason: null });
  const packet: ObjectValue = copyExact(body, { ...body, choices: [part] });
  if (packet.usage !== null) delete packet.usage;
  return encodeSSE(packet);
}

export function chatDelta(body: ObjectValue, choice: ObjectValue, delta: ObjectValue): Uint8Array {
  return choiceFrame(body, choice, { delta });
}

export function singleCandidate(raw: unknown): ObjectValue {
  return optionalObject(Array.isArray(raw) ? raw[0] : undefined);
}

export function withSingleCandidate(body: ObjectValue, index: number): ObjectValue {
  const field = Array.isArray(body.candidates) ? "candidates" : "choices";
  const entries = body[field];
  if (!Array.isArray(entries) || !entries.length) return body;
  const first = optionalObject(entries[0]);
  if (entries.length === 1 && Number(first.index ?? index) === index) return body;
  return copyExact(body, { ...body, [field]: [copyExact(first, { ...first, index })] });
}

export function withoutChoiceSourceText(source: ObjectValue): ObjectValue {
  const choice: ObjectValue = copyExact(source, { ...source });
  delete choice.logprobs;
  delete choice.message;
  return choice;
}

export function geminiParts(
  body: ObjectValue,
  candidate: ObjectValue,
  content: ObjectValue,
  parts: unknown[],
): Uint8Array {
  const safeCandidate = withoutGeminiSourceText(candidate);
  const stripped: ObjectValue = copyExact(safeCandidate, {
    ...safeCandidate,
    content: copyExact(content, { ...content, parts }),
  });
  delete stripped.finishReason;
  delete stripped.finishMessage;
  const frame: ObjectValue = copyExact(body, { ...body, candidates: [stripped] });
  delete frame.usageMetadata;
  return encodeSSE(frame);
}
