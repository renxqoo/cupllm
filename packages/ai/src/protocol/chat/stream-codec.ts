import { isPlainObject, text } from "../../values/errors.ts";
import type { StreamCodec, StreamNonTextOutput } from "../ir/stream.ts";
import { hasExtraPayload } from "../shared/native-payload.ts";
import { omitChatPath } from "../wire/conversation-text.ts";
import { createChatStreamDecoder } from "./stream-decode.ts";
import { createChatStreamWriter } from "./stream-write.ts";

const STANDARD_CHAT_DELTA_FIELDS = new Set([
  "role",
  "content",
  "reasoning",
  "reasoning_content",
  "tool_calls",
  "function_call",
  "refusal",
  "audio",
  "annotations",
  "images",
  "obfuscation",
  "index",
]);

const STANDARD_CHAT_MESSAGE_FIELDS = new Set([
  ...STANDARD_CHAT_DELTA_FIELDS,
  "name",
  "tool_call_id",
  "thinking_blocks",
  "reasoning_details",
]);

function hasRedactedThinkingBlock(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return false;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (isPlainObject(block) && block.type === "redacted_thinking" && text(block.data).length > 0)
      return true;
  }
  return false;
}

export function hasChatMessagePayload(
  message: unknown,
  reasoningPath?: readonly string[],
): boolean {
  if (!isPlainObject(message)) return false;
  if (hasRedactedThinkingBlock(message.thinking_blocks)) return true;
  const singleReasoningKey = reasoningPath?.length === 1 ? reasoningPath[0] : undefined;
  const nestedReasoningPath = reasoningPath && reasoningPath.length > 1 ? reasoningPath : undefined;
  const inspect = nestedReasoningPath ? omitChatPath(message, nestedReasoningPath) : message;
  return hasExtraPayload(inspect, STANDARD_CHAT_MESSAGE_FIELDS, singleReasoningKey);
}

function hasChatNativePayload(
  _type: string,
  body: Record<string, unknown>,
  reasoningPath?: readonly string[],
): StreamNonTextOutput | undefined {
  const choices = body.choices;
  if (!Array.isArray(choices)) return undefined;
  const singleReasoningKey = reasoningPath?.length === 1 ? reasoningPath[0] : undefined;
  const nestedReasoningPath = reasoningPath && reasoningPath.length > 1 ? reasoningPath : undefined;
  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i];
    if (!isPlainObject(choice)) continue;
    const delta = choice.delta;
    if (!isPlainObject(delta)) continue;
    const audio = delta.audio;
    if (isPlainObject(audio) && text(audio.transcript)) return { other: true };
    const inspect = nestedReasoningPath ? omitChatPath(delta, nestedReasoningPath) : delta;
    if (hasExtraPayload(inspect, STANDARD_CHAT_DELTA_FIELDS, singleReasoningKey))
      return { other: true };
  }
  return undefined;
}

export const chatStreamCodec: StreamCodec = {
  delivery: "interleaved",
  signsReasoning: false,
  endsWithSentinel: true,
  holdsTerminal: true,
  allowsTrailer: false,
  repeatsOutput: false,
  hasNativePayload: hasChatNativePayload,
  createDecoder: createChatStreamDecoder,
  createWriter: createChatStreamWriter,
};
