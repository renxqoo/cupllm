import { ModelError, isPlainObject, text } from "../../values/errors.ts";
import { codeOutputType } from "./generated-files.ts";

export interface FileReference {
  readonly id: string;
  readonly readByModel: boolean;
}

const opaqueFields = new Set([
  "annotations",
  "args",
  "citations",
  "functionDeclarations",
  "function_declarations",
  "input_examples",
  "input_schema",
  "json_schema",
  "metadata",
  "parameters",
  "parametersJsonSchema",
  "parameters_json_schema",
  "responseJsonSchema",
  "responseSchema",
  "response_json_schema",
  "response_schema",
  "schema",
]);
const toolCalls = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);
const storedFilePath = /^(?:.*\/v\d+(?:alpha|beta)?\d*)?\/files\/([^/?#:]+)/i;

const MAX_FILE_URI_BYTES = 8192;
const MAX_DECODE_PASSES = 4;

function decodePath(path: string): string {
  let current = path;
  for (let i = 0; i < MAX_DECODE_PASSES; i++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return current;
    }
    if (decoded === current) return current;
    current = decoded;
  }
  if (/%[a-f\d]{2}/i.test(current))
    throw new ModelError(400, "invalid_request", "File URI encoding is too deep");
  return current;
}

function readStoredFileUri(uri: string): string | undefined {
  const trimmed = uri.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.length > MAX_FILE_URI_BYTES ||
    new TextEncoder().encode(trimmed).length > MAX_FILE_URI_BYTES
  ) {
    throw new ModelError(400, "invalid_request", "File URI exceeds 8192 bytes");
  }
  const url = URL.parse(trimmed, "relative:///");
  if (!url || url.protocol === "gs:") return undefined;
  const path = `/${decodePath(url.pathname).replaceAll("\\", "/")}`.replace(/\/+/g, "/");
  const [, name] = storedFilePath.exec(path) ?? [];
  return name && (url.protocol === "relative:" || /\/v\d/i.test(path))
    ? `files/${name}`
    : undefined;
}

function isOpaque(key: string, parent: string, type: string): boolean {
  if (opaqueFields.has(key)) return true;
  if (key === "input") return toolCalls.has(type);
  if (key === "response") {
    return (
      parent === "functionResponse" ||
      parent === "function_response" ||
      /^function_?response$/i.test(parent)
    );
  }
  return false;
}

export function collectFileReferences(body: Record<string, unknown>): FileReference[] {
  let found: Map<string, FileReference> | undefined;
  const add = (value: unknown, readByModel: boolean) => {
    const id = text(value);
    if (!id) return;
    found ??= new Map();
    found.set(id, { id, readByModel: readByModel || Boolean(found.get(id)?.readByModel) });
  };
  const visit = (value: unknown, parent: string): void => {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) visit(value[i], parent);
      return;
    }
    if (!isPlainObject(value)) return;
    const isRoot = value === body;
    const rawType = isRoot ? undefined : value.type;
    const type = typeof rawType === "string" ? rawType.trim() : "";
    if (parent === "tools" && type === "function") return;
    for (const name in value) {
      if (!Object.hasOwn(value, name)) continue;
      const key = name.endsWith("[]") ? name.slice(0, -2) : name;
      if (isRoot && key === "functions") continue;
      if (isOpaque(key, parent, type)) continue;
      const child = value[name];
      if (key === "file_id") {
        if (codeOutputType.test(type)) continue;
        add(child, type !== "container_upload");
      } else if (key === "input_file_id") {
        add(child, false);
      } else if (key === "file_ids") {
        if (Array.isArray(child)) {
          for (let i = 0; i < child.length; i++) {
            const entry = child[i];
            if (Array.isArray(entry)) {
              for (const nested of entry.flat()) add(nested, false);
            } else {
              add(entry, false);
            }
          }
        } else {
          add(child, false);
        }
      } else if (key === "fileUri" || key === "file_uri") {
        add(readStoredFileUri(text(child)), true);
      }
      if (child !== null && typeof child === "object") visit(child, key);
    }
  };
  visit(body, "");
  return found ? [...found.values()] : [];
}
