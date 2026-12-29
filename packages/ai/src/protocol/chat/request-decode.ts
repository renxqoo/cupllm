import type { Protocol } from "../../values/vocabulary.ts";
import type { Loss } from "../ir/loss.ts";
import type { RequestDecodeContext } from "../ir/request-codec.ts";
import type { Part, ToolResultBlock } from "../ir/request.ts";
import { droppableChatMessageFields, messageEnvelopeFields } from "../policy/fields.ts";
import { readChatAudioOutput } from "../shared/audio-output.ts";
import { readCacheControl, takeCacheControl } from "../shared/cache-control.ts";
import { decodeOpenAIFile } from "../shared/document.ts";
import { createOpenAIContentDecoder } from "../shared/openai-content.ts";
import { readOutputFormat } from "../shared/output-format.ts";
import { readCandidates, readLogprobsRequest, readVerbosity } from "../shared/output-options.ts";
import { checkRequestFields, readOpenAIOptions } from "../shared/request-body.ts";
import { decodeSampling, readOutputLimit } from "../shared/sampling.ts";
import { openAITextHistoryMetadata, validateTextHistoryMetadata } from "../shared/text-history.ts";
import { decodeAnthropicThinking } from "../shared/thinking.ts";
import {
  dropToolHints,
  jsonArguments,
  readFunctionTool,
  readToolChoice,
  restrictTools,
} from "../shared/tools.ts";
import {
  readContextSize,
  readSearchOptions,
  readUserLocation,
  type SearchOptions,
} from "../shared/web-search.ts";
import { bridgeChatTools } from "./client-tools.ts";
import { copyExact, numberLiteral } from "../wire/json.ts";
import { isPlainObject, object, optionalObject, text } from "../../values/errors.ts";

type JsonObject = Record<string, unknown>;

const searchOptions: SearchOptions = {
  user_location: readUserLocation,
  search_context_size: readContextSize,
};

function readFile(
  part: JsonObject,
  { onlyKeys, unsupported }: RequestDecodeContext,
): ToolResultBlock | undefined {
  if (part.type !== "file") return undefined;
  onlyKeys(part, ["type", "file"], "content");
  const file = optionalObject(part.file);
  onlyKeys(file, ["filename", "file_data", "file_id"], "content.file");
  return decodeOpenAIFile(file, unsupported);
}

function takeSearch(body: JsonObject, ctx: RequestDecodeContext): JsonObject {
  const { web_search_options: options, ...rest } = body;
  if (options === undefined || options === null) return body;
  if (!isPlainObject(options)) return ctx.unsupported("web_search_options");
  ctx.result.webSearch = readSearchOptions(options, searchOptions, ctx);
  return copyExact(body, rest);
}

function decodeReasoning(body: JsonObject, ctx: RequestDecodeContext): void {
  const { reasoning_effort: effort } = body;
  if (effort !== undefined && effort !== null) {
    if (typeof effort !== "string" || !effort.trim()) return ctx.unsupported("reasoning_effort");
    ctx.result.reasoningEffort = effort;
    ctx.result.reasoningEffortField = "reasoning_effort";
  }
  if (body.thinking !== undefined) decodeAnthropicThinking(body, ctx);
}

function decodeTools(body: JsonObject, ctx: RequestDecodeContext): void {
  const { result, unsupported, list, onlyKeys } = ctx;
  if (body.tools)
    for (const raw of list(body.tools)) {
      const tool = dropToolHints(object(raw), ctx);
      const fn = object(tool.function);
      onlyKeys(tool, ["type", "function", "cache_control"], "tool");
      if (tool.type !== "function") unsupported("hosted tools");
      const cacheControl = readCacheControl(
        tool.cache_control ?? fn.cache_control,
        "tools.cache_control",
        ctx,
      );
      result.tools.push({
        ...readFunctionTool(fn, ctx, ["cache_control"], fn.strict ?? false),
        ...(cacheControl ? { cacheControl } : {}),
      });
    }
  const choice = optionalObject(body.tool_choice);
  if (choice.type !== "allowed_tools") return readToolChoice(body.tool_choice, ctx);
  onlyKeys(choice, ["type", "allowed_tools"], "tool_choice");
  readToolChoice(restrictTools(optionalObject(choice.allowed_tools), ctx), ctx);
}

function hasValue(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function readThinkingBlocks(value: unknown, loss: Loss): Part[] {
  if (value === undefined || value === null) return [];
  const parts: Part[] = [];
  const valid =
    Array.isArray(value) &&
    value.every((raw) => {
      const block = optionalObject(raw);
      if (block.type === "redacted_thinking" && typeof block.data === "string" && block.data) {
        parts.push({ type: "reasoning", text: "", redacted: block.data });
        return true;
      }
      if (block.type !== "thinking" || typeof block.signature !== "string" || !block.signature)
        return false;
      parts.push({ type: "reasoning", text: text(block.thinking), signature: block.signature });
      return true;
    });
  if (valid) return parts;
  loss.lossy("message.thinking_blocks");
  return [];
}

function decodeMessages(body: Record<string, unknown>, ctx: RequestDecodeContext): void {
  const { mode, recordDrop, unsupported, list, onlyKeys, onlyMessageKeys, add } = ctx;
  const { openaiMessageParts, toolResultContent } = createOpenAIContentDecoder(ctx, readFile);
  for (const entry of list(body.messages)) {
    let message = object(entry);
    if (mode === "compat") {
      for (const field of droppableChatMessageFields(message.role)) {
        if (message[field] === undefined) continue;
        if (message[field] !== null) recordDrop(`message.${field}`);
        const { [field]: _dropped, ...rest } = message;
        message = rest;
      }
    }
    const { rest, cacheControl } = takeCacheControl(message, "message", ctx);
    message = rest;
    const signedReasoning =
      message.role === "assistant" ? readThinkingBlocks(message.thinking_blocks, ctx) : [];
    onlyMessageKeys(
      message,
      [
        ...messageEnvelopeFields("chat", message)!,
        ...(message.role === "assistant" ? ["thinking_blocks"] : []),
      ],
      "message",
    );
    if (message.role === "assistant") {
      validateTextHistoryMetadata(message, openAITextHistoryMetadata, "message", ctx);
    }
    if (message.name && message.role !== "tool") unsupported("message.name");
    const parts: Part[] = [...signedReasoning];
    const reasoningRaw = message.reasoning_content;
    if (reasoningRaw !== undefined && reasoningRaw !== null) {
      if (typeof reasoningRaw !== "string") unsupported("message.reasoning_content");
      if ((reasoningRaw as string).length > 0 && !signedReasoning.length) {
        parts.push({ type: "reasoning", text: reasoningRaw as string });
      }
    }
    if (message.role === "tool") {
      parts.push({
        type: "result",
        id: text(message.tool_call_id),
        name: text(message.name),
        ...toolResultContent(message.content ?? ""),
      });
    } else {
      parts.push(...openaiMessageParts(message.content, message.role));
      const refusal = message.refusal;
      if (refusal !== undefined && refusal !== null) {
        if (typeof refusal !== "string") unsupported("message.refusal");
        else if (refusal) parts.push({ type: "refusal", text: refusal });
      }
    }
    if (message.tool_calls)
      for (const raw of list(message.tool_calls)) {
        const call = object(raw);
        const fn = object(call.function);
        onlyKeys(call, ["id", "type", "function", "index"], "tool_call");
        onlyKeys(fn, ["name", "arguments"], "tool_call.function");
        if (call.type !== "function") unsupported("non-function tool");
        parts.push({
          type: "call",
          id: text(call.id),
          name: text(fn.name),
          arguments: jsonArguments(fn.arguments),
        });
      }
    const last = parts.at(-1);
    if (cacheControl && last) last.cacheControl = cacheControl;
    add(message.role, parts, message.role === "tool" ? "tool_results" : undefined);
  }
}

export function decodeChatRequest(source: JsonObject, ctx: RequestDecodeContext): void {
  const body = bridgeChatTools(takeSearch(source, ctx), ctx);
  checkRequestFields(body, "chat", ctx, { accepted: ["thinking"] });
  readOpenAIOptions(body, ctx);
  readLogprobsRequest(body.logprobs, body.top_logprobs, ctx);
  readVerbosity(body.verbosity, "verbosity", ctx);
  readCandidates(body.n, "n", ctx);
  const modalities = Array.isArray(body.modalities) ? body.modalities : ["text"];
  if (modalities.includes("image")) ctx.result.imageOutput = true;
  if (modalities.includes("audio")) ctx.result.audioOutput = readChatAudioOutput(body, ctx);
  else if (hasValue(body.audio)) ctx.lossy("audio");
  decodeReasoning(body, ctx);
  decodeMessages(body, ctx);
  if (hasValue(body.max_tokens) && hasValue(body.max_completion_tokens))
    ctx.unsupported("conflicting output token limits");
  const limitKey =
    body.max_completion_tokens !== undefined && body.max_completion_tokens !== null
      ? "max_completion_tokens"
      : "max_tokens";
  readOutputLimit(body[limitKey], ctx, numberLiteral(body, limitKey));
  const unlimitedTopK = body.top_k === 0 || body.top_k === -1;
  decodeSampling(
    body,
    {
      temperature: ["temperature"],
      topP: ["top_p"],
      topK: [unlimitedTopK ? "" : "top_k"],
      stop: ["stop"],
    },
    ctx,
  );
  decodeTools(body, ctx);
  const format = readOutputFormat(body.response_format, ctx, true);
  if (format) ctx.result.outputFormat = format;
}

export function readIncludeChatUsage(protocol: Protocol, body: JsonObject): boolean {
  return protocol === "chat" && optionalObject(body.stream_options).include_usage === true;
}
