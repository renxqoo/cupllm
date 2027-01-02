import type { Loss } from "../ir/loss.ts";
import type { RequestDecodeContext } from "../ir/request-codec.ts";
import type { NormalRequest, Tool } from "../ir/request.ts";
import { copyExact, parseClientJson, stringifyExact, trackExactChild } from "../wire/json.ts";
import { object, optionalObject, text } from "../../values/errors.ts";
import { webSearchName } from "./web-search.ts";

type JsonObject = Record<string, unknown>;

const functionToolFields = [
  "type",
  "name",
  "description",
  "parameters",
  "input_schema",
  "strict",
] as const;

const toolChoiceFields = ["type", "name", "function", "disable_parallel_tool_use"];

export function jsonArguments(value: unknown): string {
  return typeof value === "string" ? value : stringifyExact(value ?? {});
}

export function readCallInput(args: string, { mode, recordDrop }: Loss): JsonObject {
  try {
    return object(parseClientJson(args.trim() ? args : "{}"));
  } catch (error) {
    if (mode === "strict") throw error;
    recordDrop("tool_calls.arguments");
    return { raw_arguments: args };
  }
}

const toolHints = ["input_examples", "defer_loading", "allowed_callers"];

export function dropToolHints(tool: JsonObject, { mode, recordDrop }: Loss): JsonObject {
  if (mode === "strict") return tool;
  const rest = { ...tool };
  for (const hint of toolHints) {
    const value = tool[hint];
    if (value !== undefined && value !== null) {
      if (hint === "allowed_callers" && (!Array.isArray(value) || !value.includes("direct")))
        continue;
      recordDrop(`tools.${hint}`);
    }
    delete rest[hint];
  }
  return copyExact(tool, rest);
}

export function readFunctionTool(
  fn: JsonObject,
  { unsupported, onlyKeys }: RequestDecodeContext,
  extraFields: readonly string[],
  strict: unknown,
): Tool {
  onlyKeys(fn, [...functionToolFields, ...extraFields], "tool");
  if (strict !== undefined && strict !== null && typeof strict !== "boolean")
    return unsupported("tool.strict");
  const schema = fn.parameters ?? fn.input_schema ?? undefined;
  if (
    strict === true &&
    schema !== undefined &&
    (typeof schema !== "object" || Array.isArray(schema))
  )
    return unsupported("tool.parameters");
  return {
    name: text(fn.name),
    description: text(fn.description),
    schema:
      strict === true && schema === undefined
        ? { type: "object", properties: {}, required: [], additionalProperties: false }
        : optionalObject(schema),
    ...(typeof strict === "boolean" ? { strict } : {}),
  };
}

export function readToolChoice(choice: unknown, ctx: RequestDecodeContext): void {
  const { result, unsupported, onlyKeys } = ctx;
  if (choice === undefined || choice === null) return;
  if (choice === "auto" || choice === "none" || choice === "required") {
    result.toolChoice = choice;
    return;
  }
  if (typeof choice !== "object" || Array.isArray(choice)) return unsupported("tool_choice");
  const { type, name, function: fn, disable_parallel_tool_use: serial } = object(choice);
  onlyKeys(object(choice), toolChoiceFields, "tool_choice");
  if (fn) onlyKeys(object(fn), ["name"], "tool_choice.function");
  if (serial !== undefined) {
    if (typeof serial !== "boolean") return unsupported("disable_parallel_tool_use");
    result.parallelToolCalls = !serial;
  }
  const hasFunction = fn !== undefined && fn !== null;
  const selected = text(name ?? optionalObject(fn).name);
  if (type === "function" || type === "tool") {
    if (
      !selected ||
      (name !== undefined && hasFunction) ||
      !result.tools.some((tool) => tool.name === selected)
    )
      return unsupported("tool_choice");
    result.toolChoice = { name: selected };
    return;
  }
  if (selected || hasFunction) return unsupported("tool_choice");
  if (type === "none" || type === "auto") result.toolChoice = type;
  else if (type === "any") result.toolChoice = "required";
  else unsupported("tool_choice");
}

export function restrictTools(allowed: JsonObject, ctx: RequestDecodeContext): unknown {
  const { result, unsupported, list, onlyKeys } = ctx;
  const path = "tool_choice.allowed_tools";
  onlyKeys(allowed, ["mode", "tools"], path);
  const names = new Set(
    list(allowed.tools).map((raw) => {
      const tool = optionalObject(raw);
      return text(tool.name ?? optionalObject(tool.function).name);
    }),
  );
  if (!names.size || [...names].some((name) => !result.tools.some((tool) => tool.name === name)))
    unsupported(path);
  result.tools = result.tools.filter((tool) => names.has(tool.name));
  return allowed.mode;
}

export function prepareTools(
  request: NormalRequest,
  body: JsonObject,
  loss: Loss,
  keeps: { strict?: true; eagerInput?: true; cacheControl?: true },
): readonly Tool[] {
  for (const tool of request.tools) {
    if (request.stream && tool.eagerInputStreaming && !keeps.eagerInput)
      loss.lossy("tools.eager_input_streaming", "tool.eager_input_streaming");
    if (tool.strict === true && !keeps.strict)
      loss.lossy("strict_tool_validation", "strict tool validation");
    if (tool.cacheControl && !keeps.cacheControl) loss.lossy("tools.cache_control");
    if (request.webSearch && tool.name === webSearchName) loss.unsupported("tool name collision");
    trackExactChild(body, tool.schema);
  }
  return request.tools;
}
