import type { RequestDecodeContext } from "../ir/request-codec.ts";
import type { ToolResultBlock } from "../ir/request.ts";
import { messageEnvelopeFields } from "../policy/fields.ts";
import { decodeOpenAIFile } from "../shared/document.ts";
import { createOpenAIContentDecoder } from "../shared/openai-content.ts";
import { readOutputFormat } from "../shared/output-format.ts";
import { openReasoningSeal } from "../shared/reasoning-seal.ts";
import { checkRequestFields, readOpenAIOptions } from "../shared/request-body.ts";
import { decodeSampling, readOutputLimit } from "../shared/sampling.ts";
import { readHostedOptions, takeHostedTool } from "../shared/hosted-tool.ts";
import {
  codeOutputsInclude,
  logprobsInclude,
  readLogprobsRequest,
  readVerbosity,
} from "../shared/output-options.ts";
import { jsonArguments, readFunctionTool, readToolChoice, restrictTools } from "../shared/tools.ts";
import {
  readAllowedDomains,
  readBlockedDomains,
  readContextSize,
  readMaxUses,
  readSearchOptions,
  readUserLocation,
  type SearchOptions,
} from "../shared/web-search.ts";
import { copyExact, numberLiteral } from "../wire/json.ts";
import { object, optionalObject, text } from "../../values/errors.ts";
import { bridgeResponsesTools } from "./tools.ts";

type JsonObject = Record<string, unknown>;

const searchOptions: SearchOptions = {
  type: () => {},
  user_location: readUserLocation,
  search_context_size: readContextSize,
  filters: (search, value, path, loss) => {
    readSearchOptions(
      optionalObject(value),
      { allowed_domains: readAllowedDomains, blocked_domains: readBlockedDomains },
      loss,
      search,
      path,
    );
  },
  external_web_access: "hint",
  search_content_types: "hint",
};

function isSearchTool({ type }: JsonObject): boolean {
  return /^web_search(?:_preview(?:_.+)?)?$/.test(String(type));
}

function takeSearch(source: JsonObject, ctx: RequestDecodeContext): JsonObject {
  const { body, tool } = takeHostedTool(source, "web search", isSearchTool, ctx);
  if (!tool) return body;
  const search = readSearchOptions(tool, searchOptions, ctx);
  ctx.result.webSearch = search;
  const { max_tool_calls: limit, tool_choice: choice, ...rest } = body;
  if (limit !== undefined && limit !== null) readMaxUses(search, limit, "max_tool_calls", ctx);
  if (isSearchTool(optionalObject(choice))) search.forced = true;
  else if (choice !== undefined) rest.tool_choice = choice;
  return copyExact(body, rest);
}

function takeCode(source: JsonObject, ctx: RequestDecodeContext): JsonObject {
  const isCodeTool = ({ type }: JsonObject) => type === "code_interpreter";
  const { body, tool } = takeHostedTool(source, "code execution", isCodeTool, ctx);
  if (!tool) return body;
  const path = "tools.code_interpreter";
  readHostedOptions(tool, path, ["type", "container"], ["allowed_callers"], ctx);
  if (typeof tool.container === "string") return ctx.unsupported(`${path}.container`);
  const { file_ids: files, ...container } = optionalObject(tool.container);
  if (Array.isArray(files) && files.length) return ctx.unsupported(`${path}.container.file_ids`);
  readHostedOptions(container, `${path}.container`, ["type"], ["memory_limit"], ctx);
  ctx.result.codeExecution = {};
  if (!isCodeTool(optionalObject(body.tool_choice))) return body;
  ctx.result.codeExecution.forced = true;
  const { tool_choice: _choice, ...rest } = body;
  return copyExact(body, rest);
}

function takeInclude(source: JsonObject, ctx: RequestDecodeContext): JsonObject {
  const { include, top_logprobs: top, ...rest } = source;
  const values = Array.isArray(include) ? include : [];
  const enabled = values.includes(logprobsInclude);
  if (enabled || top !== undefined) readLogprobsRequest(enabled, top, ctx);
  if (include === undefined || include === null) return copyExact(source, rest);
  const known = new Set<unknown>([logprobsInclude, codeOutputsInclude]);
  const unmet = values.filter((value) => !known.has(value));
  return copyExact(
    source,
    values.length && !unmet.length ? rest : { ...rest, include: values.length ? unmet : include },
  );
}

function readFile(
  part: JsonObject,
  { lossy, onlyKeys, unsupported }: RequestDecodeContext,
): ToolResultBlock | undefined {
  if (part.type !== "input_file") return undefined;
  if (part.detail !== undefined && part.detail !== null) lossy("content.detail");
  onlyKeys(part, ["type", "filename", "file_data", "file_url", "file_id", "detail"], "content");
  return decodeOpenAIFile(part, unsupported);
}

function decodeReasoning(body: JsonObject, ctx: RequestDecodeContext): void {
  const { mode, unsupported, onlyKeys, lossy, result } = ctx;
  if (body.reasoning === undefined || body.reasoning === null) return;
  if (typeof body.reasoning !== "object" || Array.isArray(body.reasoning)) unsupported("reasoning");
  const reasoning = object(body.reasoning);
  for (const field of ["summary", "generate_summary"]) {
    const value = reasoning[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") unsupported(`reasoning.${field}`);
    lossy(`reasoning.${field}`);
  }
  onlyKeys(
    reasoning,
    ["effort", "summary", ...(mode === "compat" ? ["generate_summary"] : [])],
    "reasoning",
  );
  const { effort } = reasoning;
  if (effort === undefined || effort === null) return;
  if (typeof effort !== "string" || !effort.trim()) return unsupported("reasoning.effort");
  result.reasoningEffort = effort;
  result.reasoningEffortField = "reasoning_effort";
}

function decodeTools(body: JsonObject, ctx: RequestDecodeContext): void {
  const { result, unsupported, list } = ctx;
  if (body.tools)
    for (const raw of list(body.tools)) {
      const tool = object(raw);
      if (tool.type !== "function") unsupported("hosted tools");
      result.tools.push(readFunctionTool(tool, ctx, [], tool.strict));
    }
  const { type, ...allowed } = optionalObject(body.tool_choice);
  readToolChoice(type === "allowed_tools" ? restrictTools(allowed, ctx) : body.tool_choice, ctx);
}

function decodeText(body: JsonObject, ctx: RequestDecodeContext): void {
  if (!body.text) return;
  const { onlyKeys, result } = ctx;
  const options = object(body.text);
  onlyKeys(options, ["format", "verbosity"], "text");
  readVerbosity(options.verbosity, "text.verbosity", ctx);
  const format = readOutputFormat(options.format, ctx);
  if (format) result.outputFormat = format;
}

function decodeInput(body: Record<string, unknown>, ctx: RequestDecodeContext): void {
  const { mode, recordDrop, unsupported, list, onlyKeys, onlyMessageKeys, add } = ctx;
  const { openaiMessageParts, toolResultContent } = createOpenAIContentDecoder(
    ctx,
    readFile,
    "output_text",
  );
  if (body.instructions) add("system", [{ type: "text", text: text(body.instructions) }]);
  if (typeof body.input === "string") {
    add("user", [{ type: "text", text: body.input }]);
    return;
  }
  for (const raw of list(body.input)) {
    const item = object(raw);
    if (
      item.type === "web_search_call" ||
      item.type === "code_interpreter_call" ||
      item.type === "image_generation_call"
    ) {
      ctx.lossy(`input.${item.type}`);
      continue;
    }
    const messageFields = messageEnvelopeFields("responses", item);
    const validateItem = messageFields ? onlyMessageKeys : onlyKeys;
    validateItem(
      item,
      item.type === "function_call"
        ? ["type", "id", "call_id", "name", "arguments", "status"]
        : item.type === "function_call_output"
          ? ["type", "id", "call_id", "output", "status"]
          : item.type === "reasoning"
            ? ["type", "id", "summary", "content", "status", "encrypted_content"]
            : (messageFields ?? ["type", "id", "role", "content", "status"]),
      "input",
    );
    if (item.type === "function_call") {
      add(
        "assistant",
        [
          {
            type: "call",
            id: text(item.call_id),
            name: text(item.name),
            arguments: jsonArguments(item.arguments),
          },
        ],
        "assistant",
      );
    } else if (item.type === "function_call_output") {
      const id = text(item.call_id);
      if (!id.trim()) unsupported("tool result without call ID");
      if (item.output === undefined) unsupported("function_call_output.output");
      const content = toolResultContent(item.output);
      add(
        "user",
        [
          {
            type: "result",
            id,
            name: "",
            ...content,
          },
        ],
        "tool_results",
      );
    } else if (item.type === "reasoning") {
      const seal = openReasoningSeal(item.encrypted_content);
      if (!seal && item.encrypted_content !== undefined && item.encrypted_content !== null) {
        if (mode !== "compat") unsupported("input.encrypted_content");
        recordDrop("input.encrypted_content");
      }
      const texts: string[] = [];
      for (const segments of [item.summary, item.content]) {
        if (!Array.isArray(segments)) continue;
        for (const entry of segments) {
          const segment = optionalObject(entry);
          if (typeof segment.text === "string" && segment.text.length > 0) texts.push(segment.text);
        }
        if (texts.length > 0) break;
      }
      const proof = seal?.(texts.join(""));
      if (seal && !proof) {
        if (mode === "strict") unsupported("reasoning_history.signature");
        recordDrop("reasoning_history.signature");
      }
      if (texts.length > 0 || proof) {
        add("assistant", [{ type: "reasoning", text: texts.join(""), ...proof }], "assistant");
      }
    } else if (!item.type || item.type === "message") {
      const phase = item.phase;
      if (
        phase !== undefined &&
        phase !== null &&
        phase !== "commentary" &&
        phase !== "final_answer"
      )
        unsupported("input.phase");
      add(
        item.role,
        openaiMessageParts(item.content, item.role),
        item.role === "assistant" ? "assistant" : undefined,
      );
    } else {
      unsupported(`input type ${text(item.type)}`);
    }
  }
}

export function decodeResponsesRequest(source: JsonObject, ctx: RequestDecodeContext): void {
  const { mode, recordDrop, unsupported, result } = ctx;
  const { body, bindings } = bridgeResponsesTools(
    takeInclude(takeCode(takeSearch(source, ctx), ctx), ctx),
    unsupported,
    mode,
    recordDrop,
  );
  checkRequestFields(body, "responses", ctx, { diagnostic: "client_metadata" });
  decodeText(body, ctx);
  readOpenAIOptions(body, ctx);
  if (bindings) result.toolBindings = bindings;
  decodeReasoning(body, ctx);
  decodeInput(body, ctx);
  readOutputLimit(body.max_output_tokens, ctx, numberLiteral(body, "max_output_tokens"));
  decodeSampling(
    body,
    {
      temperature: ["temperature"],
      topP: ["top_p"],
      topK: ["top_k"],
      stop: ["stop"],
    },
    ctx,
  );
  decodeTools(body, ctx);
}
