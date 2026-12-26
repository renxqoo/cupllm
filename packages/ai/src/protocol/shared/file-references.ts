import { isPlainObject, text } from "../../values/errors.ts";
import { codeOutputType } from "./generated-files.ts";

export interface FileReference {
  readonly id: string;
  readonly readByModel: boolean;
}

const opaqueFields = new Set([
  "annotations",
  "args",
  "citations",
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

function decodePath(path: string): string {
  try {
    const decoded = decodeURIComponent(path);
    return decoded === path ? path : decodePath(decoded);
  } catch {
    return path;
  }
}

function readStoredFileUri(uri: string): string | undefined {
  const url = URL.parse(uri.trim(), "relative:///");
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
  return key === "response" && /^function_?response$/i.test(parent);
}

export function collectFileReferences(body: Record<string, unknown>): FileReference[] {
  const found = new Map<string, FileReference>();
  const add = (value: unknown, readByModel: boolean) => {
    const id = text(value);
    if (id) found.set(id, { id, readByModel: readByModel || Boolean(found.get(id)?.readByModel) });
  };
  const visit = (value: unknown, parent: string): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, parent);
      return;
    }
    if (!isPlainObject(value)) return;
    const type = value === body ? "" : text(value.type);
    for (const [name, child] of Object.entries(value)) {
      const key = name.replace(/\[\]$/, "");
      if (isOpaque(key, parent, type)) continue;
      if (key === "file_id" && codeOutputType.test(type)) continue;
      if (key === "file_id") add(child, type !== "container_upload");
      else if (key === "input_file_id") add(child, false);
      else if (key === "file_ids") for (const id of [child].flat()) add(id, false);
      else if (key === "fileUri" || key === "file_uri") add(readStoredFileUri(text(child)), true);
      if (typeof child === "object") visit(child, key);
    }
  };
  visit(body, "");
  return [...found.values()];
}
