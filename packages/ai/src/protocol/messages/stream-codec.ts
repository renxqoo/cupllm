import { isPlainObject, text } from "../../values/errors.ts";
import type { StreamCodec, StreamNonTextOutput } from "../ir/stream.ts";
import { hasExtraPayload } from "../shared/native-payload.ts";
import { isServerToolBlock } from "./code-execution.ts";
import { createMessagesStreamDecoder } from "./stream-decode.ts";
import { createMessagesStreamWriter } from "./stream-write.ts";

const STANDARD_MESSAGES_DELTA_TYPES = new Set([
  "text_delta",
  "thinking_delta",
  "signature_delta",
  "input_json_delta",
  "citations_delta",
]);

const STANDARD_MESSAGES_BLOCK_TYPES = new Set([
  "text",
  "thinking",
  "redacted_thinking",
  "tool_use",
  "mcp_tool_use",
  "mcp_tool_result",
  "container_upload",
]);

const TYPE_META_FIELDS = new Set(["type"]);
const BLOCK_META_FIELDS = new Set(["type", "id", "status", "index"]);

export function hasMessagesBlockPayload(block: unknown): boolean {
  if (!isPlainObject(block)) return false;
  const blockType = text(block.type);
  return (
    Boolean(blockType) &&
    !STANDARD_MESSAGES_BLOCK_TYPES.has(blockType) &&
    !isServerToolBlock(block) &&
    hasExtraPayload(block, BLOCK_META_FIELDS)
  );
}

function hasMessagesNativePayload(
  type: string,
  body: Record<string, unknown>,
): StreamNonTextOutput | undefined {
  if (type === "content_block_delta" && isPlainObject(body.delta)) {
    const deltaType = text(body.delta.type);
    return !STANDARD_MESSAGES_DELTA_TYPES.has(deltaType) &&
      hasExtraPayload(body.delta, TYPE_META_FIELDS)
      ? { other: true }
      : undefined;
  }
  if (type === "content_block_start")
    return hasMessagesBlockPayload(body.content_block) ? { other: true } : undefined;
  return undefined;
}

const NON_TEXT_MESSAGES_BLOCK_TYPES = new Set([
  "image",
  "audio",
  "document",
  "code_execution_tool_result",
  "bash_code_execution_tool_result",
  "text_editor_code_execution_tool_result",
]);

function hasMessagesNonTextOutput(type: string, body: Record<string, unknown>): boolean {
  return type === "content_block_start" && hasMessagesNonTextBlock(body.content_block);
}

export function hasMessagesNonTextBlock(block: unknown): boolean {
  if (!isPlainObject(block)) return false;
  const blockType = text(block.type);
  if (blockType === "redacted_thinking") return text(block.data).length > 0;
  return NON_TEXT_MESSAGES_BLOCK_TYPES.has(blockType);
}

export const messagesStreamCodec: StreamCodec = {
  delivery: "closed",
  signsReasoning: true,
  endsWithSentinel: false,
  holdsTerminal: true,
  allowsTrailer: false,
  repeatsOutput: false,
  hasNativePayload: hasMessagesNativePayload,
  hasNonTextOutput: hasMessagesNonTextOutput,
  createDecoder: createMessagesStreamDecoder,
  createWriter: createMessagesStreamWriter,
};
