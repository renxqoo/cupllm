import { isPresent, pickAlias } from "./fields.ts";
import { normalizeLegacyOutputSchema, outputSchemaObject } from "./output-format.ts";
import type { RequestDecodeContext } from "../ir/request-codec.ts";
import { type Tool } from "../ir/request.ts";
import { object, text } from "../../values/errors.ts";

const geminiResponseSchemaFields = ["response", "responseJsonSchema", "response_json_schema"];

function readDeclarations(rawTools: unknown, ctx: RequestDecodeContext): Tool[] {
  const { mode, recordDrop, list, onlyKeys, unsupported } = ctx;
  const tools: Tool[] = [];
  for (const value of list(rawTools)) {
    const tool = object(value);
    onlyKeys(tool, ["functionDeclarations", "function_declarations"], "tool");
    const declarations = pickAlias(
      tool,
      "functionDeclarations",
      "function_declarations",
      "tool.functionDeclarations",
      unsupported,
    );
    if (!declarations) unsupported("hosted tools");
    for (const raw of list(declarations)) {
      const fn = object(raw);
      onlyKeys(
        fn,
        [
          "name",
          "description",
          "parameters",
          "parametersJsonSchema",
          "parameters_json_schema",
          ...(mode === "compat" ? geminiResponseSchemaFields : []),
        ],
        "tool.functionDeclarations",
      );
      if (geminiResponseSchemaFields.some((field) => isPresent(fn[field])))
        recordDrop("tool.functionDeclarations.response");
      const jsonSchema = pickAlias(
        fn,
        "parametersJsonSchema",
        "parameters_json_schema",
        "tool.functionDeclarations.parametersJsonSchema",
        unsupported,
      );
      if (isPresent(fn.parameters) && isPresent(jsonSchema))
        unsupported("tool.functionDeclarations.parameters");
      const schema = isPresent(jsonSchema)
        ? outputSchemaObject(
            jsonSchema,
            "tool.functionDeclarations.parametersJsonSchema",
            unsupported,
          )
        : isPresent(fn.parameters)
          ? normalizeLegacyOutputSchema(fn.parameters, "tool.functionDeclarations.parameters", ctx)
          : {};
      tools.push({
        name: text(fn.name),
        description: text(fn.description),
        schema,
      });
    }
  }
  return tools;
}

function readChoice(body: Record<string, unknown>, ctx: RequestDecodeContext): void {
  const { lossy, list, onlyKeys, unsupported, result } = ctx;
  const rawConfig = pickAlias(body, "toolConfig", "tool_config", "toolConfig", unsupported);
  if (rawConfig === undefined) return;
  const toolConfig = object(rawConfig);
  onlyKeys(toolConfig, ["functionCallingConfig", "function_calling_config"], "toolConfig");
  const raw = pickAlias(
    toolConfig,
    "functionCallingConfig",
    "function_calling_config",
    "toolConfig.functionCallingConfig",
    unsupported,
  );
  if (raw === undefined) return;
  const calling = object(raw);
  onlyKeys(calling, ["mode", "allowedFunctionNames", "allowed_function_names"], "tool_choice");
  const allowed = pickAlias(
    calling,
    "allowedFunctionNames",
    "allowed_function_names",
    "allowedFunctionNames",
    unsupported,
  );
  switch (calling.mode) {
    case "VALIDATED":
      lossy("toolConfig.functionCallingConfig.mode", "tool_choice");
      result.toolChoice = "auto";
      break;
    case "AUTO":
      result.toolChoice = "auto";
      break;
    case "NONE":
      result.toolChoice = "none";
      break;
    case "ANY":
      result.toolChoice = "required";
      break;
    default:
      unsupported("tool_choice");
  }
  if (allowed === undefined) return;
  const names = list(allowed);
  if (
    calling.mode !== "ANY" ||
    !names.length ||
    names.some((name) => !result.tools.some((tool) => tool.name === name))
  )
    unsupported("allowedFunctionNames");
  result.tools = result.tools.filter((tool) => names.includes(tool.name));
  if (names.length === 1) result.toolChoice = { name: String(names[0]) };
}

export function decodeGeminiTools(body: Record<string, unknown>, ctx: RequestDecodeContext): void {
  if (body.tools) ctx.result.tools.push(...readDeclarations(body.tools, ctx));
  readChoice(body, ctx);
}
