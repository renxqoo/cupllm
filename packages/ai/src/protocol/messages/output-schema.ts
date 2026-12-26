import { isPlainObject } from "../../values/errors.ts";
import { copyExact, numberLiteral, stringifyExact } from "../wire/json.ts";

const unenforcedKeywords = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
  "prefixItems",
  "additionalItems",
  "unevaluatedItems",
  "minProperties",
  "maxProperties",
  "patternProperties",
  "propertyNames",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedProperties",
  "if",
  "then",
  "else",
  "not",
  "contentEncoding",
  "contentMediaType",
  "contentSchema",
  "examples",
  "example",
  "readOnly",
  "writeOnly",
  "deprecated",
  "$schema",
  "$id",
  "$comment",
]);
const annotations = new Set([
  "examples",
  "example",
  "readOnly",
  "writeOnly",
  "deprecated",
  "$schema",
  "$id",
  "$comment",
]);
const formats = new Set([
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "uri",
  "ipv4",
  "ipv6",
  "uuid",
]);
const schemaMaps = new Set(["properties", "$defs", "definitions"]);
const schemaLists = new Set(["anyOf", "allOf"]);

function isEnforced(key: string, value: unknown): boolean {
  if (key === "minItems") return value === 0 || value === 1;
  if (key === "format") return typeof value === "string" && formats.has(value);
  return !unenforcedKeywords.has(key);
}

function transformMap(value: unknown, onLoss: () => void): unknown {
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, schema]) => [name, transform(schema, onLoss)]),
  );
}

function transformList(value: unknown, onLoss: () => void): unknown {
  return Array.isArray(value) ? value.map((schema) => transform(schema, onLoss)) : value;
}

function allowNull(schema: Record<string, unknown>): Record<string, unknown> {
  const { description, ...rest } = schema;
  if (typeof rest.type === "string" && !rest.enum && !("const" in rest) && !rest.allOf)
    return { ...schema, type: [rest.type, "null"] };
  return {
    ...(description === undefined ? {} : { description }),
    anyOf: [...(Array.isArray(rest.anyOf) ? rest.anyOf : [rest]), { type: "null" }],
  };
}

function transform(value: unknown, onLoss: () => void): unknown {
  if (!isPlainObject(value)) return value;
  const notes: string[] = [];
  let next: Record<string, unknown> = {};
  let nullable = false;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "nullable") {
      nullable = entry === true;
    } else if (key === "oneOf") {
      next.anyOf = transformList(entry, onLoss);
    } else if (schemaMaps.has(key)) {
      next[key] = transformMap(entry, onLoss);
    } else if (schemaLists.has(key)) {
      next[key] = transformList(entry, onLoss);
    } else if (key === "items") {
      next.items = transform(entry, onLoss);
    } else if (key === "additionalProperties") {
      if (entry !== false && isPlainObject(entry)) {
        notes.push(`additionalProperties: ${stringifyExact(entry)}`);
        onLoss();
      }
    } else if (isEnforced(key, entry)) {
      next[key] = entry;
    } else if (!annotations.has(key)) {
      notes.push(`${key}: ${numberLiteral(value, key) ?? stringifyExact(entry)}`);
      onLoss();
    }
  }
  next = copyExact(value, next);
  if (next.type === "object" || (isPlainObject(next.properties) && next.type === undefined))
    next.additionalProperties = false;
  if (notes.length)
    next.description = [next.description, `(${notes.join(", ")})`].filter(Boolean).join(" ");
  return nullable ? allowNull(next) : next;
}

export function portableOutputSchema(
  schema: Record<string, unknown>,
  onLoss: () => void,
): Record<string, unknown> {
  return transform(schema, onLoss) as Record<string, unknown>;
}
