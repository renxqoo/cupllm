import { optionalObject } from "../../values/errors.ts";
import type { Loss } from "../ir/loss.ts";
import { copyExact } from "../wire/json.ts";

type JsonObject = Record<string, unknown>;

export function takeHostedTool(
  body: JsonObject,
  label: string,
  matches: (tool: JsonObject) => boolean,
  loss: Loss,
): { body: JsonObject; tool?: JsonObject } {
  if (!Array.isArray(body.tools)) return { body };
  const found = body.tools.filter((tool) => matches(optionalObject(tool)));
  if (!found.length) return { body };
  if (found.length > 1) return loss.unsupported(`multiple ${label} tools`);
  const tools = copyExact(
    body.tools,
    body.tools.filter((tool) => tool !== found[0]),
  );
  return { body: copyExact(body, { ...body, tools }), tool: optionalObject(found[0]) };
}

export function readHostedOptions(
  tool: JsonObject,
  path: string,
  accepted: readonly string[],
  hints: readonly string[],
  loss: Loss,
): void {
  for (const [key, value] of Object.entries(tool)) {
    if (value === undefined || value === null || accepted.includes(key)) continue;
    if (hints.includes(key) && loss.mode === "compat") loss.recordDrop(`${path}.${key}`);
    else loss.unsupported(`${path}.${key}`);
  }
}

export function addTool(body: JsonObject, tool: JsonObject): void {
  body.tools = [...(Array.isArray(body.tools) ? body.tools : []), tool];
}
