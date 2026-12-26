import { type ConversionMode } from "../ir/request.ts";
import { type Protocol } from "../../values/vocabulary.ts";

const chatMessageFields = [
  "role",
  "content",
  "tool_calls",
  "tool_call_id",
  "name",
  "reasoning_content",
];

const chatAssistantMessageFields = [...chatMessageFields, "refusal", "annotations", "logprobs"];

export function isChatReasoningField(field: string | undefined): field is string {
  return (
    !!field &&
    !field.includes(".") &&
    (field === "reasoning_content" || !chatAssistantMessageFields.includes(field))
  );
}

const chatDroppableMessageFields = ["name"];

const chatDroppableAssistantFields = [
  ...chatDroppableMessageFields,
  "reasoning_details",
  "reasoning_items",
  "provider_specific_fields",
];

export function droppableChatMessageFields(role: unknown): readonly string[] {
  if (role === "tool") return [];
  return role === "assistant" ? chatDroppableAssistantFields : chatDroppableMessageFields;
}

const messagesFields = ["role", "content"];

const geminiFields = ["role", "parts"];

const responsesMessageFields = ["type", "id", "role", "content", "status"];

const responsesAssistantMessageFields = [...responsesMessageFields, "phase"];

const messageProtocolFields = new Set([
  ...chatAssistantMessageFields,
  "__proto__",
  "arguments",
  "audio",
  "audio_url",
  "cache_control",
  "cachedContent",
  "cached_content",
  "call_id",
  "citations",
  "constructor",
  "container",
  "context_management",
  "conversation",
  "encrypted_content",
  "file",
  "file_data",
  "fileData",
  "function_call",
  "function_response",
  "functionCall",
  "functionResponse",
  "image_url",
  "inline_data",
  "inlineData",
  "input_audio",
  "input_file",
  "input_image",
  "is_error",
  "max_completion_tokens",
  "max_output_tokens",
  "max_tokens",
  "maxOutputTokens",
  "output",
  "parts",
  "phase",
  "prefix",
  "previous_response_id",
  "prompt",
  "prompt_cache_breakpoint",
  "prototype",
  "provider_specific_fields",
  "reasoning",
  "reasoning_details",
  "reasoning_items",
  "recipient",
  "service_tier",
  "serviceTier",
  "signature",
  "summary",
  "thinking",
  "thinking_blocks",
  "thought",
  "thought_signature",
  "thoughtSignature",
  "tool_use_id",
  "type",
]);

export function messageEnvelopeFields(
  source: Protocol,
  message: Record<string, unknown>,
): readonly string[] | undefined {
  switch (source) {
    case "chat":
      return message.role === "assistant" ? chatAssistantMessageFields : chatMessageFields;
    case "messages":
      return messagesFields;
    case "gemini":
      return geminiFields;
    case "responses":
      if (!message.type || message.type === "message")
        return message.role === "assistant"
          ? responsesAssistantMessageFields
          : responsesMessageFields;
  }
}

export function isMessageExtension(field: string, allowed: readonly string[]): boolean {
  return !allowed.includes(field) && !messageProtocolFields.has(field);
}

export function messageFieldValidator(
  mode: ConversionMode,
  recordDrop: (field: string, metricField?: string) => void,
  unsupported: (field: string) => never,
): (message: Record<string, unknown>, allowed: readonly string[], path: string) => void {
  const reported = new Set<string>();
  return (message, allowed, path) => {
    for (const field of Object.keys(message)) {
      if (message[field] === null || allowed.includes(field)) continue;
      if (mode === "strict" || !isMessageExtension(field, allowed)) {
        unsupported(`${path}.${field}`);
      }
      const fallback = `${path}.*`;
      const qualified = `${path}.${field}`;
      if (
        !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(field) ||
        (reported.size >= 16 && !reported.has(qualified))
      ) {
        recordDrop(fallback, fallback);
        continue;
      }
      reported.add(qualified);
      recordDrop(qualified, fallback);
    }
  };
}

export const requestFields: Record<Protocol, ReadonlySet<string>> = {
  chat: new Set([
    "model",
    "messages",
    "stream",
    "stream_options",
    "max_tokens",
    "max_completion_tokens",
    "temperature",
    "top_p",
    "stop",
    "tools",
    "tool_choice",
    "prompt_cache_key",
    "parallel_tool_calls",
    "response_format",
    "n",
    "store",
    "reasoning_effort",
    "seed",
    "top_k",
    "logprobs",
    "top_logprobs",
    "verbosity",
    "modalities",
    "audio",
  ]),
  responses: new Set([
    "model",
    "input",
    "instructions",
    "stream",
    "max_output_tokens",
    "temperature",
    "top_p",
    "tools",
    "tool_choice",
    "prompt_cache_key",
    "parallel_tool_calls",
    "text",
    "store",
    "reasoning",
  ]),
  messages: new Set([
    "model",
    "messages",
    "system",
    "stream",
    "max_tokens",
    "temperature",
    "top_p",
    "top_k",
    "stop_sequences",
    "tools",
    "tool_choice",
    "thinking",
    "output_config",
  ]),
  gemini: new Set([
    "model",
    "contents",
    "systemInstruction",
    "system_instruction",
    "generationConfig",
    "generation_config",
    "tools",
    "toolConfig",
    "tool_config",
    "stream",
  ]),
};

export const compatDroppedFields: Record<Protocol, ReadonlySet<string>> = {
  chat: new Set([
    "metadata",
    "user",
    "session_id",
    "service_tier",
    "frequency_penalty",
    "presence_penalty",
    "logit_bias",
    "prompt_cache_retention",
    "safety_identifier",
    "min_p",
    "repetition_penalty",
    "models",
    "route",
    "provider",
    "transforms",
    "usage",
    "cache",
    "tags",
    "plugins",
    "prediction",
  ]),
  responses: new Set([
    "metadata",
    "user",
    "session_id",
    "service_tier",
    "truncation",
    "include",
    "max_tool_calls",
    "background",
    "prompt_cache_retention",
    "safety_identifier",
    "stream_options",
    "models",
    "route",
    "provider",
    "transforms",
    "usage",
    "cache",
    "tags",
    "plugins",
  ]),
  messages: new Set([
    "metadata",
    "service_tier",
    "cache_control",
    "context_management",
    "inference_geo",
    "session_id",
    "models",
    "route",
    "provider",
    "transforms",
    "usage",
    "cache",
    "tags",
    "plugins",
  ]),
  gemini: new Set([
    "safetySettings",
    "safety_settings",
    "serviceTier",
    "service_tier",
    "labels",
    "session_id",
    "models",
    "route",
    "provider",
    "transforms",
    "usage",
    "cache",
    "tags",
    "plugins",
  ]),
};

export function isKnownRequestParameter(field: string, extraFields?: readonly string[]): boolean {
  return (
    Boolean(extraFields?.includes(field)) ||
    Object.values(requestFields).some((fields) => fields.has(field)) ||
    Object.values(compatDroppedFields).some((fields) => fields.has(field))
  );
}
