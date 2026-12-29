import { isPlainObject, text } from "../../values/errors.ts";
import type { StreamCodec, StreamNonTextOutput } from "../ir/stream.ts";
import { hasExtraPayload, hasNonEmptyValue } from "../shared/native-payload.ts";
import { createResponsesStreamDecoder } from "./stream-decode.ts";
import { createResponsesStreamWriter } from "./stream-write.ts";

const STANDARD_RESPONSES_DELTA_TYPES = new Set([
  "response.output_text.delta",
  "response.refusal.delta",
  "response.reasoning_text.delta",
  "response.reasoning_summary_text.delta",
  "response.function_call_arguments.delta",
  "response.custom_tool_call_input.delta",
  "response.mcp_call_arguments.delta",
]);

const STANDARD_RESPONSES_DONE_TYPES = new Set([
  "response.output_text.done",
  "response.refusal.done",
  "response.reasoning_text.done",
  "response.reasoning_summary_text.done",
  "response.reasoning_summary_part.done",
  "response.function_call_arguments.done",
  "response.custom_tool_call_input.done",
  "response.mcp_call_arguments.done",
  "response.output_item.done",
  "response.content_part.done",
  "response.code_interpreter_call_code.done",
]);

const STANDARD_RESPONSES_ITEM_TYPES = new Set([
  "message",
  "reasoning",
  "function_call",
  "custom_tool_call",
  "web_search_call",
  "file_search_call",
  "mcp_call",
  "mcp_list_tools",
  "mcp_approval_request",
  "tool_search_call",
]);

const STANDARD_RESPONSES_MESSAGE_PARTS = new Set([
  "output_text",
  "refusal",
  "reasoning_text",
  "summary_text",
]);

const RESPONSES_DELTA_META_FIELDS = new Set([
  "type",
  "sequence_number",
  "item_id",
  "output_index",
  "content_index",
  "obfuscation",
]);

const RESPONSES_ITEM_META_FIELDS = new Set(["type", "id", "status"]);

function hasResponsesNonStandardPartPayload(part: unknown): boolean {
  if (!isPlainObject(part)) return false;
  const partType = text(part.type);
  return (
    !STANDARD_RESPONSES_MESSAGE_PARTS.has(partType) &&
    hasExtraPayload(part, RESPONSES_ITEM_META_FIELDS)
  );
}

export function hasResponsesItemPayload(item: unknown): StreamNonTextOutput | undefined {
  if (!isPlainObject(item)) return undefined;
  const itemType = text(item.type);
  if (itemType === "reasoning") {
    return text(item.encrypted_content).length > 0 ? { other: true } : undefined;
  }
  if (itemType === "code_interpreter_call") {
    return Boolean(text(item.code)) || hasNonEmptyValue(item.outputs) ? { other: true } : undefined;
  }
  if (itemType === "message") {
    return Array.isArray(item.content) && item.content.some(hasResponsesNonStandardPartPayload)
      ? { other: true }
      : undefined;
  }
  if (itemType === "image_generation_call") {
    return hasExtraPayload(item, RESPONSES_ITEM_META_FIELDS) ? { image: true } : undefined;
  }
  return Boolean(itemType) &&
    !STANDARD_RESPONSES_ITEM_TYPES.has(itemType) &&
    hasExtraPayload(item, RESPONSES_ITEM_META_FIELDS)
    ? { other: true }
    : undefined;
}

function hasResponsesNativePayload(
  type: string,
  body: Record<string, unknown>,
): StreamNonTextOutput | undefined {
  if (type === "response.code_interpreter_call_code.delta")
    return text(body.delta) ? { other: true } : undefined;
  if (type === "response.code_interpreter_call_code.done")
    return text(body.code) ? { other: true } : undefined;
  if (type === "response.image_generation_call.partial_image")
    return hasExtraPayload(body, RESPONSES_DELTA_META_FIELDS) ? { image: true } : undefined;
  if (type === "response.content_part.added" || type === "response.content_part.done")
    return hasResponsesNonStandardPartPayload(body.part) ? { other: true } : undefined;
  if (
    type.startsWith("response.") &&
    type.endsWith(".delta") &&
    !STANDARD_RESPONSES_DELTA_TYPES.has(type)
  ) {
    return hasExtraPayload(body, RESPONSES_DELTA_META_FIELDS) ? { other: true } : undefined;
  }
  if (
    type.startsWith("response.") &&
    type.endsWith(".done") &&
    !STANDARD_RESPONSES_DONE_TYPES.has(type)
  ) {
    return hasExtraPayload(body, RESPONSES_DELTA_META_FIELDS) ? { other: true } : undefined;
  }
  if (type === "response.output_item.added" || type === "response.output_item.done")
    return hasResponsesItemPayload(body.item);
  if (type === "response.completed" || type === "response.incomplete") {
    const response = body.response;
    if (!isPlainObject(response) || !Array.isArray(response.output)) return undefined;
    let merged: StreamNonTextOutput | undefined;
    for (let i = 0; i < response.output.length; i++) {
      const itemPayload = hasResponsesItemPayload(response.output[i]);
      if (itemPayload) merged = merged ? { ...merged, ...itemPayload } : { ...itemPayload };
    }
    return merged;
  }
  return undefined;
}

function isResponsesNonTextItem(item: unknown): boolean {
  if (!isPlainObject(item)) return false;
  const itemType = text(item.type);
  if (itemType === "reasoning") return text(item.encrypted_content).length > 0;
  if (itemType === "code_interpreter_call") {
    return Boolean(text(item.code)) || hasNonEmptyValue(item.outputs);
  }
  if (itemType === "image_generation_call") {
    return hasExtraPayload(item, RESPONSES_ITEM_META_FIELDS);
  }
  return false;
}

function hasResponsesNonTextOutput(type: string, body: Record<string, unknown>): boolean {
  if (type === "response.code_interpreter_call_code.delta") return Boolean(text(body.delta));
  if (type === "response.code_interpreter_call_code.done") return Boolean(text(body.code));
  if (type === "response.image_generation_call.partial_image") {
    return hasExtraPayload(body, RESPONSES_DELTA_META_FIELDS);
  }
  if (type === "response.output_item.added" || type === "response.output_item.done") {
    return isResponsesNonTextItem(body.item);
  }
  if (type === "response.completed" || type === "response.incomplete") {
    const response = isPlainObject(body.response) ? body.response : undefined;
    const output = response?.output;
    return Array.isArray(output) && output.some(isResponsesNonTextItem);
  }
  return false;
}

export const responsesStreamCodec: StreamCodec = {
  delivery: "closed",
  signsReasoning: false,
  endsWithSentinel: false,
  holdsTerminal: false,
  allowsTrailer: false,
  repeatsOutput: true,
  hasNativePayload: hasResponsesNativePayload,
  hasNonTextOutput: hasResponsesNonTextOutput,
  createDecoder: createResponsesStreamDecoder,
  createWriter: createResponsesStreamWriter,
};
