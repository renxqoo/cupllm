import type { Loss } from "../ir/loss.ts";
import type { RequestDecodeContext } from "../ir/request-codec.ts";
import { isPresent, pickAlias } from "./fields.ts";
import { type NormalRequest } from "../ir/request.ts";
import {
  clearExactProperty,
  copyExact,
  numberLiteral,
  setExactProperty,
  trackExactChild,
} from "../wire/json.ts";
import { optionalObject } from "../../values/errors.ts";
import { normalizedNumber } from "../../values/numbers.ts";

const schemaTypes = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);

const legacySchemaCounts = [
  ["minItems", "min_items"],
  ["maxItems", "max_items"],
  ["minLength", "min_length"],
  ["maxLength", "max_length"],
  ["minProperties", "min_properties"],
  ["maxProperties", "max_properties"],
] as const;

const optionalLegacySchemaFields = [
  "type",
  "nullable",
  "items",
  "properties",
  "required",
  "enum",
  "format",
  "title",
  "description",
  "minimum",
  "maximum",
  "pattern",
];

const maxLegacyInt64 = 9223372036854775807n;

export function outputSchemaObject(
  value: unknown,
  path: string,
  unsupported: Loss["unsupported"],
): Record<string, unknown> {
  if (!isPresent(value) || typeof value !== "object" || Array.isArray(value))
    return unsupported(path);
  return optionalObject(value);
}

function legacySchemaCount(
  literal: string,
  path: string,
  unsupported: Loss["unsupported"],
): bigint {
  let normalized: ReturnType<typeof normalizedNumber>;
  try {
    normalized = normalizedNumber(literal);
  } catch {
    return unsupported(path);
  }
  const { digits, exponent, negative } = normalized;
  if (negative || exponent < 0 || digits.length + exponent > 19) return unsupported(path);
  const count = BigInt(digits + "0".repeat(exponent));
  return count <= maxLegacyInt64 ? count : unsupported(path);
}

export function normalizeLegacyOutputSchema(
  value: unknown,
  path: string,
  ctx: Loss,
): Record<string, unknown> {
  const { unsupported } = ctx;
  const source = outputSchemaObject(value, path, unsupported);
  const schema = copyExact(source, { ...source });
  if (isPresent(source.propertyOrdering) || isPresent(source.property_ordering)) {
    ctx.lossy("schema.propertyOrdering", `${path}.propertyOrdering`);
  }
  delete schema.propertyOrdering;
  delete schema.property_ordering;
  for (const field of optionalLegacySchemaFields) if (schema[field] === null) delete schema[field];

  if (isPresent(source.type)) {
    const type = typeof source.type === "string" ? source.type.toLowerCase() : "";
    if (!schemaTypes.has(type)) return unsupported(`${path}.type`);
    schema.type = source.nullable === true && type !== "null" ? [type, "null"] : type;
  } else if (source.nullable === true) return unsupported(`${path}.nullable`);
  if (isPresent(source.nullable) && typeof source.nullable !== "boolean")
    return unsupported(`${path}.nullable`);
  delete schema.nullable;

  for (const [field, alias] of legacySchemaCounts) {
    const countPath = `${path}.${field}`;
    const raw = pickAlias(source, field, alias, countPath, unsupported);
    delete schema[field];
    delete schema[alias];
    clearExactProperty(schema, field);
    if (raw === undefined) continue;
    const key = isPresent(source[field]) ? field : alias;
    const literal = typeof raw === "number" ? (numberLiteral(source, key) ?? String(raw)) : raw;
    if (typeof literal !== "string") return unsupported(countPath);
    const count = legacySchemaCount(literal, countPath, unsupported);
    const number = Number(count);
    schema[field] = number;
    if (!Number.isSafeInteger(number)) setExactProperty(schema, field, count.toString());
  }

  if (isPresent(source.items)) {
    const items = normalizeLegacyOutputSchema(source.items, `${path}.items`, ctx);
    schema.items = items;
    trackExactChild(schema, items);
  }
  if (isPresent(source.properties)) {
    const properties = outputSchemaObject(source.properties, `${path}.properties`, unsupported);
    const entries = Object.entries(properties).map(
      ([key, node]) => [key, normalizeLegacyOutputSchema(node, `${path}.properties`, ctx)] as const,
    );
    const normalized = Object.fromEntries(entries);
    for (const [, node] of entries) trackExactChild(normalized, node);
    schema.properties = normalized;
    trackExactChild(schema, normalized);
  }
  const anyOf = pickAlias(source, "anyOf", "any_of", `${path}.anyOf`, unsupported);
  delete schema.anyOf;
  delete schema.any_of;
  if (anyOf !== undefined) {
    if (!Array.isArray(anyOf)) return unsupported(`${path}.anyOf`);
    const branches = anyOf.map((node) => normalizeLegacyOutputSchema(node, `${path}.anyOf`, ctx));
    for (const branch of branches) trackExactChild(branches, branch);
    schema.anyOf = branches;
    trackExactChild(schema, branches);
  }
  return schema;
}

export function decodeGeminiOutputFormat(
  config: Record<string, unknown>,
  ctx: RequestDecodeContext,
): NormalRequest["outputFormat"] {
  const { unsupported, onlyKeys } = ctx;
  const schemalessJson = (path: string): NormalRequest["outputFormat"] => {
    ctx.lossy(path, "generationConfig JSON output without a schema");
    return { type: "json_object", needsInstruction: true };
  };
  const format = config.responseFormat ?? config.response_format;
  const mime = config.responseMimeType ?? config.response_mime_type;
  const jsonSchema = config.responseJsonSchema ?? config.response_json_schema;
  const legacySchema = config.responseSchema ?? config.response_schema;
  if (isPresent(format)) {
    const path = "generationConfig.responseFormat";
    if ([mime, jsonSchema, legacySchema].some(isPresent)) return unsupported(path);
    if (typeof format !== "object" || Array.isArray(format)) return unsupported(path);
    const modalities = optionalObject(format);
    onlyKeys(modalities, ["text"], path);
    if (!isPresent(modalities.text)) return undefined;
    if (typeof modalities.text !== "object" || Array.isArray(modalities.text))
      return unsupported(`${path}.text`);
    const output = optionalObject(modalities.text);
    onlyKeys(output, ["mimeType", "mime_type", "schema"], `${path}.text`);
    const textMime = pickAlias(
      output,
      "mimeType",
      "mime_type",
      `${path}.text.mimeType`,
      unsupported,
    );
    if (textMime === "APPLICATION_JSON") {
      if (!isPresent(output.schema)) return schemalessJson(`${path}.text.mimeType`);
      const schema = outputSchemaObject(output.schema, `${path}.text.schema`, unsupported);
      return { type: "json_schema", schema };
    }
    if (
      isPresent(output.schema) ||
      (isPresent(textMime) && textMime !== "TEXT_PLAIN" && textMime !== "MIME_TYPE_UNSPECIFIED")
    )
      return unsupported(`${path}.text`);
    return undefined;
  }
  if (isPresent(mime) && mime !== "application/json" && mime !== "text/plain")
    return unsupported("generationConfig.responseMimeType");
  if (isPresent(jsonSchema) && isPresent(legacySchema))
    return unsupported("generationConfig.responseSchema");
  if (isPresent(jsonSchema) || isPresent(legacySchema)) {
    if (mime !== "application/json") return unsupported("generationConfig.responseMimeType");
    const schema = isPresent(jsonSchema)
      ? outputSchemaObject(jsonSchema, "generationConfig.responseJsonSchema", unsupported)
      : normalizeLegacyOutputSchema(legacySchema, "generationConfig.responseSchema", ctx);
    return { type: "json_schema", schema };
  }
  if (mime === "application/json") return schemalessJson("generationConfig.responseMimeType");
  return undefined;
}
