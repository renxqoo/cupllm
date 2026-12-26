import type { RequestDecodeContext } from "../ir/request-codec.ts";
import type { NormalRequest } from "../ir/request.ts";
import { isPlainObject, optionalObject } from "../../values/errors.ts";

export const jsonObjectInstruction = "Respond with a valid JSON object.";

const schemaFields = ["name", "description", "schema", "strict"];

export function readOutputFormat(
  raw: unknown,
  { unsupported, onlyKeys }: RequestDecodeContext,
  nested = false,
): NormalRequest["outputFormat"] {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) return unsupported("response_format");
  if (!Object.keys(raw).length) return undefined;
  if (raw.type !== "json_schema") {
    onlyKeys(raw, ["type"], "format");
    if (raw.type === "json_object") return { type: "json_object" };
    return raw.type === "text" ? undefined : unsupported("response_format");
  }
  onlyKeys(raw, nested ? ["type", "json_schema"] : ["type", ...schemaFields], "format");
  if (nested && !isPlainObject(raw.json_schema)) return unsupported("format.json_schema");
  const details = nested ? optionalObject(raw.json_schema) : raw;
  if (nested) onlyKeys(details, schemaFields, "format.json_schema");
  const { schema, name, description, strict } = details;
  if (!isPlainObject(schema)) return unsupported("format.schema");
  if (name !== null && name !== undefined && (typeof name !== "string" || !name))
    return unsupported("format.name");
  if (description !== null && description !== undefined && typeof description !== "string")
    return unsupported("format.description");
  if (strict !== null && strict !== undefined && typeof strict !== "boolean")
    return unsupported("format.strict");
  return {
    type: "json_schema",
    schema,
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof strict === "boolean" ? { strict } : {}),
  };
}
