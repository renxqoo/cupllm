import type { RequestDecodeContext } from "../ir/request-codec.ts";
import type { ToolBindings, ToolIdentity } from "../ir/request.ts";
import { isIncomplete, type Finish } from "../ir/finish.ts";
import {
  customToolSchema,
  describeCustomTool,
  readCustomInput,
  wrapCustomInput,
} from "../shared/custom-tools.ts";
import { copyExact } from "../wire/json.ts";
import { isPlainObject, object, optionalObject, text } from "../../values/errors.ts";

type JsonObject = Record<string, unknown>;

const isCustom = (value: unknown) => optionalObject(value).type === "custom";
const present = (value: unknown) => value !== undefined && value !== null;

function bridgeCustomTool(raw: unknown, ctx: RequestDecodeContext): unknown {
  if (!isCustom(raw)) return raw;
  const { onlyKeys, unsupported, lossy } = ctx;
  const tool = object(raw);
  const { custom: declared, type: _type, ...rest } = tool;
  const custom = isPlainObject(declared) ? declared : unsupported("tool.custom");
  onlyKeys(custom, ["name", "description", "format"], "tool.custom");
  const format = optionalObject(custom.format);
  const { grammar } = format;
  if (format.type === "grammar" && isPlainObject(grammar)) {
    onlyKeys(format, ["type", "grammar"], "tool.format");
    lossy("tool.format");
  } else if (present(custom.format) && format.type !== "text") unsupported("tool.format");
  return {
    ...rest,
    type: "function",
    function: {
      name: custom.name,
      description: describeCustomTool(custom.description, grammar),
      parameters: customToolSchema(),
    },
  };
}

function bridgeCustomChoice(choice: unknown): unknown {
  if (!isPlainObject(choice)) return choice;
  if (choice.type === "allowed_tools" && isPlainObject(choice.allowed_tools)) {
    const { tools } = choice.allowed_tools;
    if (!Array.isArray(tools) || !tools.some(isCustom)) return choice;
    const allowed = { ...choice.allowed_tools, tools: tools.map(bridgeCustomChoice) };
    return { ...choice, allowed_tools: allowed };
  }
  if (!isCustom(choice)) return choice;
  const { custom, ...rest } = choice;
  return { ...rest, type: "function", function: custom };
}

function bridgeCustomCall(raw: unknown, { onlyKeys, unsupported }: RequestDecodeContext): unknown {
  if (!isCustom(raw)) return raw;
  const { custom, ...rest } = object(raw);
  const { input, ...call } = isPlainObject(custom) ? custom : unsupported("tool_call.custom");
  onlyKeys(call, ["name"], "tool_call.custom");
  if (typeof input !== "string") return unsupported("tool_call.custom.input");
  return {
    ...rest,
    type: "function",
    function: { name: call.name, arguments: wrapCustomInput(input) },
  };
}

function bridgeMessages(messages: readonly unknown[], ctx: RequestDecodeContext): unknown[] {
  const open: { id: string; name: string }[] = [];
  let calls = 0;
  const nextId = () => `call_legacy_${calls++}`;
  return messages.map((raw) => {
    const message = optionalObject(raw);
    const { function_call: call, ...rest } = message;
    if (message.role === "assistant" && present(call)) {
      if (Array.isArray(message.tool_calls) && message.tool_calls.length)
        return ctx.unsupported("message.function_call");
      const fn = object(call);
      const id = nextId();
      open.push({ id, name: text(fn.name) });
      return copyExact(message, { ...rest, tool_calls: [{ id, type: "function", function: fn }] });
    }
    if (message.role === "function") {
      const index = open.findLastIndex(({ name }) => name === message.name);
      const [answered] = index < 0 ? [] : open.splice(index, 1);
      return copyExact(message, {
        ...message,
        role: "tool",
        tool_call_id: answered?.id ?? nextId(),
      });
    }
    if (!Array.isArray(message.tool_calls) || !message.tool_calls.some(isCustom)) return raw;
    const toolCalls = message.tool_calls.map((item) => bridgeCustomCall(item, ctx));
    return copyExact(message, { ...message, tool_calls: toolCalls });
  });
}

function bridgeFunctions(source: JsonObject, ctx: RequestDecodeContext): JsonObject {
  const { functions, function_call: choice, ...body } = source;
  if (!present(functions) && !present(choice)) return source;
  if (present(body.tools) || present(body.tool_choice)) ctx.unsupported("functions with tools");
  const tools = present(functions) ? ctx.list(functions) : [];
  const named = isPlainObject(choice) ? { type: "function", function: choice } : choice;
  return copyExact(source, {
    ...body,
    tools: tools.map((fn) => ({ type: "function", function: fn })),
    ...(present(named) ? { tool_choice: named } : {}),
    ...(tools.length ? { parallel_tool_calls: false } : {}),
  });
}

function bindTools(
  tools: readonly unknown[],
  legacy: boolean,
  ctx: RequestDecodeContext,
): ToolBindings | undefined {
  if (!legacy && !tools.some(isCustom)) return undefined;
  const bindings = new Map<string, ToolIdentity>();
  for (const raw of tools) {
    const tool = optionalObject(raw);
    const custom = isCustom(tool);
    const name = text(optionalObject(custom ? tool.custom : tool.function).name);
    if (bindings.has(name)) ctx.unsupported("tool name collision");
    const type = legacy ? "legacy_function_call" : custom ? "custom_tool_call" : "function_call";
    bindings.set(name, { type, name });
  }
  return bindings;
}

export function bridgeChatTools(source: JsonObject, ctx: RequestDecodeContext): JsonObject {
  const { tool_choice: choice, ...body } = bridgeFunctions(source, ctx);
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const legacy = Array.isArray(source.functions) && source.functions.length > 0;
  const bindings = bindTools(tools, legacy, ctx);
  if (bindings) ctx.result.toolBindings = bindings;
  if (tools.some(isCustom)) body.tools = tools.map((tool) => bridgeCustomTool(tool, ctx));
  if (choice !== undefined) body.tool_choice = bridgeCustomChoice(choice);
  if (Array.isArray(body.messages)) body.messages = bridgeMessages(body.messages, ctx);
  return copyExact(source, body);
}

export function usesBridgedChatTools(body: JsonObject): boolean {
  const { functions, function_call: choice, tools, messages } = body;
  return (
    present(functions) ||
    present(choice) ||
    (Array.isArray(tools) && tools.some(isCustom)) ||
    (Array.isArray(messages) &&
      messages.some((raw) => {
        const { role, function_call: call, tool_calls: calls } = optionalObject(raw);
        return (
          role === "function" || present(call) || (Array.isArray(calls) && calls.some(isCustom))
        );
      }))
  );
}

export function isLegacyRequest(bindings: ToolBindings | undefined): boolean {
  const [first] = bindings?.values() ?? [];
  return first?.type === "legacy_function_call";
}

export function readFinishedInput(args: string, finish: Finish): string | undefined {
  try {
    return readCustomInput(args);
  } catch (error) {
    if (isIncomplete(finish)) return undefined;
    throw error;
  }
}
