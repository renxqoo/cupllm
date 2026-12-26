import { ModelError, object, optionalObject, text } from "../../values/errors.ts";
import { parseProviderJson } from "../wire/json.ts";

type JsonObject = Record<string, unknown>;

export function customToolSchema(): JsonObject {
  return {
    type: "object",
    properties: { input: { type: "string" } },
    required: ["input"],
    additionalProperties: false,
  };
}

export function describeCustomTool(description: unknown, grammar?: unknown): string {
  const { syntax, definition } = optionalObject(grammar);
  const rule =
    text(definition) && `The input must match this ${text(syntax)} grammar:\n${text(definition)}`;
  return [text(description), rule].filter(Boolean).join("\n\n");
}

export function wrapCustomInput(input: string): string {
  return JSON.stringify({ input });
}

export function readCustomInput(args: string): string {
  try {
    const { input } = object(parseProviderJson(args));
    if (typeof input === "string") return input;
  } catch {}
  throw new ModelError(502, "conversion_loss", "Invalid input for a bridged custom tool");
}
