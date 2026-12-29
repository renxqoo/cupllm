import type { RequestDecodeContext } from "../ir/request-codec.ts";
import type { Part, ToolResultBlock } from "../ir/request.ts";
import {
  codeExecutionName,
  isCodeExecutionCall,
  isCodeExecutionResult,
  isCodeExecutionTool,
} from "./code-execution.ts";
import { messageEnvelopeFields } from "../policy/fields.ts";
import { decodeMessagesDocument, inlineImage, textDocument } from "../shared/document.ts";
import { isValidToolResultImageUrl } from "../shared/openai-content.ts";
import { readOutputFormat } from "../shared/output-format.ts";
import { checkRequestFields } from "../shared/request-body.ts";
import { decodeSampling, readOutputLimit } from "../shared/sampling.ts";
import {
  anthropicTextHistoryMetadata,
  validateTextHistoryMetadata,
} from "../shared/text-history.ts";
import { decodeAnthropicThinking } from "../shared/thinking.ts";
import { readHostedOptions, takeHostedTool } from "../shared/hosted-tool.ts";
import { dropToolHints, jsonArguments, readFunctionTool, readToolChoice } from "../shared/tools.ts";
import {
  readAllowedDomains,
  readBlockedDomains,
  readMaxUses,
  readSearchOptions,
  readUserLocation,
  webSearchName,
  type SearchOptions,
} from "../shared/web-search.ts";
import { copyExact, numberLiteral } from "../wire/json.ts";
import { object, optionalObject, text } from "../../values/errors.ts";

type JsonObject = Record<string, unknown>;

const searchOptions: SearchOptions = {
  type: () => {},
  name: () => {},
  user_location: readUserLocation,
  allowed_domains: readAllowedDomains,
  blocked_domains: readBlockedDomains,
  max_uses: readMaxUses,
  allowed_callers: "hint",
  response_inclusion: "hint",
  defer_loading: "hint",
  cache_control: "hint",
  strict: "hint",
};

function takeSearch(source: JsonObject, ctx: RequestDecodeContext): JsonObject {
  const { body, tool } = takeHostedTool(
    source,
    "web search",
    ({ type }) => /^web_search(?:_\d{8})?$/.test(String(type)),
    ctx,
  );
  if (!tool) return body;
  const search = readSearchOptions(tool, searchOptions, ctx);
  ctx.result.webSearch = search;
  const { tool_choice: choice, ...rest } = body;
  const { type, name } = optionalObject(choice);
  if (type !== "tool" || name !== webSearchName) return body;
  search.forced = true;
  return copyExact(body, rest);
}

function takeCode(source: JsonObject, ctx: RequestDecodeContext): JsonObject {
  const { body, tool } = takeHostedTool(
    source,
    "code execution",
    ({ type }) => isCodeExecutionTool(type),
    ctx,
  );
  if (!tool) return body;
  readHostedOptions(
    tool,
    "tools.code_execution",
    ["type", "name"],
    ["allowed_callers", "defer_loading", "cache_control", "strict"],
    ctx,
  );
  ctx.result.codeExecution = {};
  const { tool_choice: choice, ...rest } = body;
  const { type, name } = optionalObject(choice);
  if (type !== "tool" || name !== codeExecutionName) return body;
  ctx.result.codeExecution.forced = true;
  return copyExact(body, rest);
}

function decodeTools(body: JsonObject, ctx: RequestDecodeContext): void {
  const { mode, result, unsupported, lossy, list } = ctx;
  if (body.tools)
    for (const raw of list(body.tools)) {
      const tool = dropToolHints(object(raw), ctx);
      if (tool.cache_control !== undefined) lossy("tools.cache_control", "tool.cache_control");
      if (tool.type !== undefined && tool.type !== "custom") unsupported("versioned tool");
      const { eager_input_streaming: eager } = tool;
      if (eager !== undefined && typeof eager !== "boolean")
        return unsupported("tool.eager_input_streaming");
      if (tool.strict === true) lossy("strict_tool_validation", "strict tool validation");
      result.tools.push({
        ...readFunctionTool(
          tool,
          ctx,
          ["eager_input_streaming", ...(mode === "compat" ? ["cache_control"] : [])],
          tool.strict === true ? undefined : tool.strict,
        ),
        ...(eager === undefined ? {} : { eagerInputStreaming: eager }),
      });
    }
  readToolChoice(body.tool_choice, ctx);
}

function decodeMessages(body: Record<string, unknown>, ctx: RequestDecodeContext): void {
  const { mode, lossy, unsupported, list, onlyKeys, onlyMessageKeys, add } = ctx;
  const decodeAnthropicImage = (
    rawSource: unknown,
  ): Extract<ToolResultBlock, { type: "image" }> => {
    const sourceObj = object(rawSource);
    onlyKeys(sourceObj, ["type", "data", "media_type", "url"], "image.source");
    if (sourceObj.type === "base64") {
      return inlineImage(sourceObj.data, sourceObj.media_type, unsupported);
    }
    if (sourceObj.type === "url") {
      const url = typeof sourceObj.url === "string" ? sourceObj.url : "";
      if (!url) return unsupported("image source");
      return { type: "image", url, mime: "image/jpeg" };
    }
    return unsupported("image source");
  };
  const anthropicTextFields = [
    "type",
    "text",
    "cache_control",
    ...(mode === "compat" ? anthropicTextHistoryMetadata : []),
  ];
  const readAnthropicText = (part: Record<string, unknown>): string => {
    onlyKeys(part, anthropicTextFields, "content");
    validateTextHistoryMetadata(part, anthropicTextHistoryMetadata, "content", ctx);
    return text(part.text);
  };
  const readAnthropicDocument = (part: Record<string, unknown>) => {
    onlyKeys(
      part,
      part.type === "document"
        ? ["type", "source", "title", "context", "citations", "cache_control"]
        : ["type", "source", "title", "content", "citations", "cache_control"],
      "content",
    );
    if (optionalObject(part.citations).enabled === true) lossy("document.citations");
    if (part.type === "document") return decodeMessagesDocument(part, unsupported);
    const body = list(part.content).map((entry) => {
      const { type, text: value } = object(entry);
      return type === "text" && typeof value === "string"
        ? value
        : unsupported("search_result.content");
    });
    return textDocument(body.join("\n"), { title: part.title, context: part.source });
  };
  const anthropicParts = (content: unknown): Part[] => {
    if (typeof content === "string") return [{ type: "text", text: content }];
    const parts: Part[] = [];
    for (const entry of list(content)) {
      const part = object(entry);
      if (part.cache_control !== undefined) lossy("content.cache_control", "cache_control");
      const fields: Record<string, string[]> = {
        thinking: ["type", "thinking", "signature"],
        redacted_thinking: ["type", "data"],
        image: ["type", "source", "cache_control"],
        tool_use: ["type", "id", "name", "input", "cache_control"],
        tool_result: ["type", "tool_use_id", "is_error", "content", "cache_control"],
      };
      if (
        (part.type === "server_tool_use" && part.name === webSearchName) ||
        part.type === "web_search_tool_result" ||
        isCodeExecutionCall(part) ||
        isCodeExecutionResult(part)
      ) {
        lossy(`content.${part.type}`, `content type ${part.type}`);
        continue;
      }
      if (part.type === "document" || part.type === "search_result") {
        parts.push(readAnthropicDocument(part));
        continue;
      }
      if (part.type !== "text") {
        const typeName = text(part.type);
        onlyKeys(part, Object.hasOwn(fields, typeName) ? fields[typeName]! : ["type"], "content");
      }
      switch (part.type) {
        case "text":
          parts.push({ type: "text", text: readAnthropicText(part) });
          break;
        case "thinking":
          parts.push({
            type: "reasoning",
            text: text(part.thinking),
            ...(typeof part.signature === "string" ? { signature: part.signature } : {}),
          });
          break;
        case "redacted_thinking":
          lossy("content.redacted_thinking", "content type redacted_thinking");
          break;
        case "image":
          parts.push(decodeAnthropicImage(part.source));
          break;
        case "tool_use":
          parts.push({
            type: "call",
            id: text(part.id),
            name: text(part.name),
            arguments: jsonArguments(part.input),
          });
          break;
        case "tool_result": {
          if (part.is_error !== undefined && typeof part.is_error !== "boolean") {
            unsupported("error or structured tool result");
          }
          if (part.is_error === true)
            lossy("tool_result.is_error", "error or structured tool result");
          let resultContent = "";
          let resultBlocks: ToolResultBlock[] | undefined;
          if (typeof part.content === "string") {
            resultContent = part.content;
          } else if (part.content === undefined) {
            resultContent = "";
          } else if (Array.isArray(part.content)) {
            const parsedBlocks: ToolResultBlock[] = [];
            let hasMedia = false;
            for (const subEntry of part.content) {
              const sub = object(subEntry);
              if (sub.cache_control !== undefined) lossy("content.cache_control", "cache_control");
              if (sub.type === "text" && typeof sub.text === "string") {
                parsedBlocks.push({ type: "text", text: readAnthropicText(sub) });
              } else if (sub.type === "image") {
                onlyKeys(sub, ["type", "source", "cache_control"], "content");
                const img = decodeAnthropicImage(sub.source);
                if (!isValidToolResultImageUrl(img.url)) unsupported("tool result image source");
                hasMedia = true;
                parsedBlocks.push(img);
              } else if (sub.type === "document" || sub.type === "search_result") {
                const document = readAnthropicDocument(sub);
                hasMedia ||= document.type === "document";
                parsedBlocks.push(document);
              } else if (sub.type === "tool_reference" && typeof sub.tool_name === "string") {
                onlyKeys(sub, ["type", "tool_name", "cache_control"], "content");
                parsedBlocks.push({ type: "text", text: `Loaded tool: ${sub.tool_name}` });
              } else {
                unsupported("error or structured tool result");
              }
            }
            if (hasMedia) resultBlocks = parsedBlocks;
            else
              resultContent = parsedBlocks
                .map((block) => (block.type === "text" ? block.text : ""))
                .join("\n");
          } else {
            unsupported("error or structured tool result");
          }
          parts.push({
            type: "result",
            id: text(part.tool_use_id),
            name: "",
            ...(resultBlocks ? { blocks: resultBlocks } : { content: resultContent }),
          });
          break;
        }
        default:
          unsupported(`content type ${text(part.type)}`);
      }
    }
    return parts;
  };
  if (body.system) add("system", anthropicParts(body.system));
  for (const raw of list(body.messages)) {
    const message = object(raw);
    onlyMessageKeys(message, messageEnvelopeFields("messages", message)!, "message");
    add(message.role, anthropicParts(message.content));
  }
}

export function decodeMessagesRequest(source: JsonObject, ctx: RequestDecodeContext): void {
  const body = takeCode(takeSearch(source, ctx), ctx);
  checkRequestFields(body, "messages", ctx, { diagnostic: ctx.options.diagnosticField });
  const outputConfig = optionalObject(body.output_config);
  ctx.onlyKeys(outputConfig, ["format", "effort"], "output_config");
  decodeAnthropicThinking(body, ctx);
  decodeMessages(body, ctx);
  readOutputLimit(body.max_tokens, ctx, numberLiteral(body, "max_tokens"));
  decodeSampling(
    body,
    {
      temperature: ["temperature"],
      topP: ["top_p"],
      topK: ["top_k"],
      stop: ["stop_sequences"],
    },
    ctx,
  );
  decodeTools(body, ctx);
  const format = readOutputFormat(outputConfig.format, ctx);
  if (format) ctx.result.outputFormat = format;
}
