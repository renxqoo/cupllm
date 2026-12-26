import { optionalObject } from "../../values/errors.ts";
import type { HostedToolDimension, Protocol } from "../../values/vocabulary.ts";

type JsonObject = Record<string, unknown>;

interface HostedTool {
  readonly dimension: HostedToolDimension;
  readonly label: string;
  readonly responses?: RegExp;
  readonly messages?: RegExp;
  readonly gemini?: readonly string[];
  readonly messagesUsage?: string;
  readonly items: readonly string[];
}

export const hostedTools: readonly HostedTool[] = [
  {
    dimension: "web_search_calls",
    label: "web search",
    responses: /^web_search(?:_preview(?:_.*)?)?$/,
    messages: /^web_search(?:_\d{8})?$/,
    gemini: ["googleSearch", "google_search"],
    messagesUsage: "web_search_requests",
    items: ["web_search_call"],
  },
  {
    dimension: "code_interpreter_sessions",
    label: "code execution",
    responses: /^code_interpreter$/,
    messages: /^code_execution(?:_\d{8})?$/,
    gemini: ["codeExecution", "code_execution"],
    messagesUsage: "code_execution_requests",
    items: ["code_interpreter_call"],
  },
  {
    dimension: "file_search_calls",
    label: "file search",
    responses: /^file_search$/,
    items: ["file_search_call"],
  },
  {
    dimension: "web_fetch_calls",
    label: "web fetch",
    messages: /^web_fetch(?:_\d{8})?$/,
    gemini: ["urlContext", "url_context"],
    messagesUsage: "web_fetch_requests",
    items: [],
  },
  {
    dimension: "mcp_calls",
    label: "MCP",
    responses: /^mcp$/,
    messages: /^mcp_toolset$/,
    items: ["mcp_call", "mcp_tool_use"],
  },
];

const dimensionByItem = new Map(
  hostedTools.flatMap(({ dimension, items }) => items.map((item) => [item, dimension] as const)),
);

export function hostedItemDimension(type: unknown): HostedToolDimension | undefined {
  return typeof type === "string" ? dimensionByItem.get(type) : undefined;
}

export function hostedToolDimension(
  tool: JsonObject,
  protocol: Protocol,
): HostedToolDimension | undefined {
  if (protocol === "chat") return undefined;
  if (protocol === "gemini") {
    const keys = Object.keys(tool);
    return hostedTools.find(
      ({ gemini }) => gemini && keys.length > 0 && keys.every((key) => gemini.includes(key)),
    )?.dimension;
  }
  const type = String(tool.type ?? "");
  return hostedTools.find((entry) => entry[protocol]?.test(type))?.dimension;
}

export function fetchedUrls(body: JsonObject): string[] {
  if (!Array.isArray(body.candidates)) return [];
  return body.candidates.flatMap((raw) => {
    const candidate = optionalObject(raw);
    const context = optionalObject(candidate.urlContextMetadata ?? candidate.url_context_metadata);
    const entries = context.urlMetadata ?? context.url_metadata;
    if (!Array.isArray(entries)) return [];
    return entries.flatMap((entry) => {
      const { retrievedUrl, retrieved_url: snake } = optionalObject(entry);
      const url = retrievedUrl ?? snake;
      return typeof url === "string" && url ? [url] : [];
    });
  });
}
