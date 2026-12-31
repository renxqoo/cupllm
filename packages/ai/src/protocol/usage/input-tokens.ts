import { isMessageExtension, messageEnvelopeFields } from "../policy/fields.ts";
import { isResponsesToolResult } from "../responses/tools.ts";
import { geminiAudioFormat, inlineAudioTokenEstimate } from "../shared/audio.ts";
import { isVideoMediaType } from "../shared/document.ts";
import { openAITextHistoryMetadata } from "../shared/text-history.ts";
import { stringifyExact } from "../wire/json.ts";
import { isPlainObject, optionalObject } from "../../values/errors.ts";
import {
  isConversationalOperation,
  type Operation,
  type Protocol,
} from "../../values/vocabulary.ts";
import { textPartHistoryMetadata } from "./characters.ts";
import {
  estimateRules,
  reservationRules,
  videoTokenEstimate,
  type ReservedTokenOptions,
  type TokenRules,
} from "./token-rules.ts";

type InputMeter = { readonly rules: TokenRules; mediaTokens: number };

function collectTokenUnits(value: unknown, meter: InputMeter): number {
  if (typeof value === "string") return meter.rules.text(value);
  if (value === null || typeof value !== "object") return 0;
  if (Array.isArray(value)) {
    let total = 0;
    for (let i = 0; i < value.length; i++) total += collectTokenUnits(value[i], meter);
    return total;
  }
  if (!isPlainObject(value)) return 0;
  let total = 0;
  for (const key in value) {
    if (Object.hasOwn(value, key)) total += collectTokenUnits(value[key], meter);
  }
  return total;
}

function inputTokenUnits(value: unknown, meter: InputMeter): number {
  if (typeof value === "number") return 1;
  if (!Array.isArray(value)) return collectTokenUnits(value, meter);
  let total = 0;
  for (let i = 0; i < value.length; i++) total += inputTokenUnits(value[i], meter);
  return total;
}

function geminiPartTokenUnits(entry: unknown, meter: InputMeter): number {
  const part = optionalObject(entry);
  const call = part.functionCall ?? part.function_call;
  const response = part.functionResponse ?? part.function_response;
  if (!call && !response) return collectTokenUnits(entry, meter);
  let total = 0;
  for (const child of Object.values(part)) {
    if (child !== call && child !== response) {
      total += collectTokenUnits(child, meter);
      continue;
    }
    const payload = child === call ? "args" : "response";
    for (const [key, value] of Object.entries(optionalObject(child))) {
      total +=
        key === payload && value !== null && value !== undefined
          ? meter.rules.text(stringifyExact(value))
          : collectTokenUnits(value, meter);
    }
  }
  return total;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function documentTokens(source: unknown, meter: InputMeter): number {
  const obj = optionalObject(source);
  const { type, data, media_type: mime, file_id: file, url } = obj;
  let estimate = 0;
  for (const [key, child] of Object.entries(obj))
    estimate +=
      key === "data" && typeof child === "string" && child.length > 256
        ? 256
        : collectTokenUnits(child, meter);
  const hasPayload = typeof data === "string" && data.length > 0;
  const hasUrl = typeof url === "string" && url.length > 0;
  return meter.rules.attachment({
    kind: "file",
    estimate,
    ...(typeof mime === "string" ? { mime } : {}),
    ...(typeof data === "string" ? (type === "text" ? { text: data } : { data }) : {}),
    sized: (nonEmptyString(file) || type === "content") && !hasPayload && !hasUrl,
  });
}

function imageTokens(part: Record<string, unknown>, meter: InputMeter): number {
  const source = optionalObject(part.source);
  const url =
    typeof part.image_url === "string" ? part.image_url : optionalObject(part.image_url).url;
  const data =
    source.data ??
    (typeof url === "string" && url.slice(0, 5).toLowerCase() === "data:" ? url : undefined);
  const hasFileId = nonEmptyString(source.file_id) || nonEmptyString(part.file_id);
  const hasPayload =
    (typeof data === "string" && data.length > 0) ||
    (typeof url === "string" && url.length > 0) ||
    (typeof source.url === "string" && source.url.length > 0);
  return meter.rules.attachment({
    kind: "image",
    estimate: 256,
    ...(typeof data === "string" ? { data } : {}),
    sized: hasFileId && !hasPayload,
  });
}

function geminiMediaTokens(part: Record<string, unknown>, meter: InputMeter): number {
  const inline = optionalObject(part.inlineData ?? part.inline_data);
  const file = optionalObject(part.fileData ?? part.file_data);
  const inlineMime = inline.mimeType ?? inline.mime_type;
  const mime = inlineMime ?? file.mimeType ?? file.mime_type;
  const format = typeof inlineMime === "string" ? geminiAudioFormat(inlineMime) : undefined;
  const type = typeof mime === "string" ? mime : "";
  const kind = isVideoMediaType(mime)
    ? "video"
    : type.startsWith("audio/")
      ? "audio"
      : type.startsWith("image/")
        ? "image"
        : "file";
  return meter.rules.attachment({
    kind,
    estimate:
      kind === "video"
        ? videoTokenEstimate(inline.data)
        : format
          ? inlineAudioTokenEstimate(format, inline.data)
          : 256,
    ...(type ? { mime: type } : {}),
    ...(typeof inline.data === "string" ? { data: inline.data } : {}),
  });
}

export type RequestInputTokenEstimate = {
  visibleTokens: number;
  mediaEstimateTokens: number;
  tokenizerInputTokens?: number;
  providerInputTokens?: number;
};

function contentTokenUnits(
  value: unknown,
  protocol: Protocol,
  meter: InputMeter,
  omitMessageExtensions = false,
): number {
  if (!Array.isArray(value)) return collectTokenUnits(value, meter);
  let total = 0;
  for (const entry of value) {
    const part = optionalObject(entry);
    if (protocol === "gemini") {
      if (part.inlineData || part.inline_data || part.fileData || part.file_data) {
        meter.mediaTokens += geminiMediaTokens(part, meter);
      } else total += geminiPartTokenUnits(entry, meter);
      continue;
    }
    if (part.type === "image" || part.type === "image_url" || part.type === "input_image") {
      meter.mediaTokens += imageTokens(part, meter);
      continue;
    }
    if (part.type === "video_url") {
      const { url } = optionalObject(part.video_url);
      const data =
        typeof url === "string" && url.slice(0, 5).toLowerCase() === "data:" ? url : undefined;
      meter.mediaTokens += meter.rules.attachment({
        kind: "video",
        estimate: videoTokenEstimate(data),
        ...(data ? { data } : {}),
      });
      continue;
    }
    if (typeof entry === "string") {
      total += collectTokenUnits(entry, meter);
      continue;
    }
    const omitTextHistory = omitMessageExtensions
      ? textPartHistoryMetadata(protocol, part.type)
      : [];
    for (const [key, child] of Object.entries(part)) {
      if (key === "type" || key === "cache_control") continue;
      if (omitTextHistory.includes(key)) continue;
      if (
        protocol === "messages" &&
        key === "content" &&
        (part.type === "tool_result" || part.type === "search_result")
      ) {
        total += contentTokenUnits(child, protocol, meter, omitMessageExtensions);
      } else if (
        protocol === "messages" &&
        (part.type === "tool_use" || part.type === "server_tool_use") &&
        key === "input" &&
        child !== null &&
        child !== undefined
      ) {
        total += meter.rules.text(stringifyExact(child));
      } else if (part.type === "input_audio" && key === "input_audio") {
        const audio = optionalObject(child);
        meter.mediaTokens += meter.rules.attachment({
          kind: "audio",
          estimate: inlineAudioTokenEstimate(
            typeof audio.format === "string" ? audio.format : "",
            audio.data,
          ),
          ...(typeof audio.data === "string" ? { data: audio.data } : {}),
        });
      } else if (part.type === "document" && key === "source") {
        meter.mediaTokens += documentTokens(child, meter);
      } else if (part.type === "file" && key === "file") {
        const fileObj = optionalObject(child);
        const hasFileData = typeof fileObj.file_data === "string" && fileObj.file_data.length > 0;
        const hasFileUrl = typeof fileObj.file_url === "string" && fileObj.file_url.length > 0;
        const hasFileId = nonEmptyString(fileObj.file_id);
        if (hasFileData || hasFileUrl || hasFileId) {
          meter.mediaTokens += meter.rules.attachment({
            kind: "file",
            estimate: 256,
            ...(hasFileData ? { data: fileObj.file_data as string } : {}),
            sized: hasFileId && !hasFileData && !hasFileUrl,
          });
        } else {
          total += collectTokenUnits(child, meter);
        }
      } else if (
        part.type === "input_file" &&
        (key === "file_data" || key === "file_url" || (key === "file_id" && nonEmptyString(child)))
      ) {
        meter.mediaTokens += meter.rules.attachment({
          kind: "file",
          estimate: 256,
          ...(typeof child === "string" && key === "file_data" ? { data: child } : {}),
          sized: key === "file_id",
        });
      } else {
        total += collectTokenUnits(child, meter);
      }
    }
  }
  return total;
}

function turnTokenUnits(
  value: unknown,
  protocol: Protocol,
  meter: InputMeter,
  omitMessageExtensions = false,
): number {
  if (typeof value === "string" || Array.isArray(value)) return collectTokenUnits(value, meter);
  if (!isPlainObject(value)) return 0;
  const envelope = omitMessageExtensions ? messageEnvelopeFields(protocol, value) : undefined;
  let total = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (key === "role" || key === "type" || key === "id") continue;
    if (envelope && isMessageExtension(key, envelope)) continue;
    if (
      envelope &&
      protocol === "chat" &&
      value.role === "assistant" &&
      openAITextHistoryMetadata.some((field) => field === key)
    )
      continue;
    const child = value[key];
    if (
      (protocol === "gemini" ? key === "parts" : key === "content") ||
      (protocol === "responses" && isResponsesToolResult(value.type) && key === "output")
    )
      total += contentTokenUnits(child, protocol, meter, omitMessageExtensions);
    else total += collectTokenUnits(child, meter);
  }
  return total;
}

function requestTurnTokenUnits(
  turns: unknown,
  protocol: Protocol,
  meter: InputMeter,
  omitMessageExtensions: boolean,
): number {
  if (!Array.isArray(turns)) return collectTokenUnits(turns, meter);
  let total = 0;
  for (let i = 0; i < turns.length; i++)
    total += turnTokenUnits(turns[i], protocol, meter, omitMessageExtensions);
  return total;
}

function structuredOutputTokens(
  operation: Operation,
  body: Record<string, unknown>,
  meter: InputMeter,
): number {
  if (operation === "chat" || operation === "responses") {
    const format =
      operation === "chat"
        ? optionalObject(optionalObject(body.response_format).json_schema)
        : optionalObject(optionalObject(body.text).format);
    if (format.schema === undefined || format.schema === null) return 0;
    return (
      meter.rules.text(stringifyExact(format.schema)) +
      collectTokenUnits(format.name, meter) +
      collectTokenUnits(format.description, meter)
    );
  }
  let schema: unknown;
  if (operation === "messages")
    schema = optionalObject(optionalObject(body.output_config).format).schema;
  if (operation === "gemini") {
    const config = optionalObject(body.generationConfig ?? body.generation_config);
    const format = optionalObject(config.responseFormat ?? config.response_format);
    schema =
      optionalObject(format.text).schema ??
      config.responseJsonSchema ??
      config.response_json_schema ??
      config.responseSchema ??
      config.response_schema;
  }
  return schema === undefined || schema === null ? 0 : meter.rules.text(stringifyExact(schema));
}

function countConversationMessages(operation: Operation, body: Record<string, unknown>): number {
  if (operation === "chat") {
    return Array.isArray(body.messages) ? body.messages.length : 0;
  }
  if (operation === "messages") {
    const base = Array.isArray(body.messages) ? body.messages.length : 0;
    const hasSystem =
      (typeof body.system === "string" && body.system.length > 0) ||
      (Array.isArray(body.system) && body.system.length > 0);
    return base + (hasSystem ? 1 : 0);
  }
  if (operation === "responses") {
    const base = Array.isArray(body.input)
      ? body.input.length
      : typeof body.input === "string" && body.input.length > 0
        ? 1
        : 0;
    const hasInstructions = typeof body.instructions === "string" && body.instructions.length > 0;
    return base + (hasInstructions ? 1 : 0);
  }
  if (operation === "gemini") {
    const base = Array.isArray(body.contents) ? body.contents.length : 0;
    const sys = body.systemInstruction ?? body.system_instruction;
    const sysParts = optionalObject(sys).parts;
    const hasSystem = Array.isArray(sysParts) && sysParts.length > 0;
    return base + (hasSystem ? 1 : 0);
  }
  return 0;
}

const CONVERSATION_TOKENS = 3;

export function measureRequestInputTokens(
  operation: Operation,
  body: Record<string, unknown>,
  omitMessageExtensions = false,
  rules: TokenRules = estimateRules,
): RequestInputTokenEstimate {
  let total = 0;
  const meter: InputMeter = { rules, mediaTokens: 0 };
  if (operation === "chat" || operation === "messages") {
    total += contentTokenUnits(body.system, operation, meter);
    total += requestTurnTokenUnits(body.messages, operation, meter, omitMessageExtensions);
  } else if (operation === "responses") {
    total += collectTokenUnits(body.instructions, meter);
    total += requestTurnTokenUnits(body.input, operation, meter, omitMessageExtensions);
  } else if (operation === "gemini") {
    total += turnTokenUnits(body.systemInstruction ?? body.system_instruction, operation, meter);
    total += requestTurnTokenUnits(body.contents, operation, meter, omitMessageExtensions);
  } else {
    for (const field of ["prompt", "suffix", "input", "text", "lyrics", "query", "documents"])
      total += inputTokenUnits(body[field], meter);
  }
  if (isConversationalOperation(operation)) {
    const messageCount = countConversationMessages(operation, body);
    if (messageCount > 0) total += messageCount * 4 + CONVERSATION_TOKENS;
  }
  if (isConversationalOperation(operation) && Array.isArray(body.tools) && body.tools.length > 0) {
    total += meter.rules.text(stringifyExact(body.tools));
  }
  if (operation === "chat" && Array.isArray(body.functions) && body.functions.length > 0)
    total += meter.rules.text(stringifyExact(body.functions));
  total += structuredOutputTokens(operation, body, meter);
  return { visibleTokens: total, mediaEstimateTokens: meter.mediaTokens };
}

export function estimateRequestTokens(
  operation: Operation,
  body: Record<string, unknown>,
  omitMessageExtensions = false,
): number {
  const { visibleTokens, mediaEstimateTokens } = measureRequestInputTokens(
    operation,
    body,
    omitMessageExtensions,
  );
  return Math.max(1, visibleTokens) + mediaEstimateTokens;
}

export function reserveRequestTokens(
  operation: Operation,
  body: Record<string, unknown>,
  options: ReservedTokenOptions = {},
): number {
  const { visibleTokens, mediaEstimateTokens } = measureRequestInputTokens(
    operation,
    body,
    false,
    reservationRules(options),
  );
  const reservedTotal = visibleTokens + mediaEstimateTokens;
  if (options.estimatedInputTokens !== undefined) {
    return Math.max(options.estimatedInputTokens, reservedTotal);
  }
  if (visibleTokens >= 1) return reservedTotal;
  if (mediaEstimateTokens === 0) return 1;
  return Math.max(estimateRequestTokens(operation, body), reservedTotal);
}

export function reserveTurnTokens(
  operation: Operation,
  turns: readonly unknown[],
  options: ReservedTokenOptions = {},
): number {
  if (turns.length === 0) return 0;
  const field =
    operation === "gemini" ? "contents" : operation === "responses" ? "input" : "messages";
  return reserveRequestTokens(operation, { [field]: turns }, options) - CONVERSATION_TOKENS;
}
