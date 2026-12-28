import {
  isConversationalOperation,
  protocols,
  type Operation,
  type Protocol,
} from "../values/vocabulary.ts";
import type { ProviderAdapterOverrides } from "./config.ts";
import { renderEndpointUrl, resolveEndpointPath } from "./declarative.ts";
import type { DeclarativeProvider } from "./resolved.ts";

function endpointPathname(path: string | undefined): string | undefined {
  return path === undefined ? undefined : new URL(path, "https://provider.invalid").pathname;
}

export function upstreamProtocolFor(
  resolved: DeclarativeProvider,
  clientOp: Operation,
  upstreamModel: string,
  isStream = false,
  pathOverride?: ProviderAdapterOverrides["path_override"],
  extraQuery?: Record<string, string>,
  protocolOverride?: Protocol,
): Protocol | null {
  if (!isConversationalOperation(clientOp)) return null;
  if (protocolOverride) return protocolOverride;
  const dialect = resolved.config.base_dialect;
  const { config } = resolved;
  const { endpoints } = config;
  const endpoint = endpoints[clientOp] ?? endpoints.default;
  function address(
    operation: Operation,
    streaming: boolean,
    override?: ProviderAdapterOverrides["path_override"],
    preserveSelectors = false,
  ) {
    const url = renderEndpointUrl({
      baseUrl: "https://provider.invalid",
      config,
      operation,
      upstreamModel,
      isStream: streaming,
      pathOverride: override,
    });
    for (const [key, value] of Object.entries(extraQuery ?? {})) {
      if (!preserveSelectors || !url.searchParams.has(key)) url.searchParams.set(key, value);
    }
    url.searchParams.sort();
    return url.pathname + url.search;
  }
  function matchesDeclaredAddress(actual: string, operation: Operation, streaming: boolean) {
    try {
      return actual === address(operation, streaming, undefined, true);
    } catch {
      return false;
    }
  }
  function declaredProtocol(template: typeof endpoint, streaming: boolean) {
    return streaming
      ? (template?.stream_protocol ?? (template?.stream_path ? undefined : template?.protocol))
      : template?.protocol;
  }
  const protocol = declaredProtocol(endpoint, isStream);
  if (pathOverride !== undefined || Object.keys(extraQuery ?? {}).length) {
    const actual = address(clientOp, isStream, pathOverride);
    if (protocol && matchesDeclaredAddress(actual, clientOp, isStream)) return protocol;
    for (const operation of protocols) {
      for (const streaming of [isStream, !isStream]) {
        const candidate = declaredProtocol(endpoints[operation], streaming);
        if (candidate && matchesDeclaredAddress(actual, operation, streaming)) return candidate;
      }
    }
  } else if (protocol) return protocol;
  if (dialect === "openai_chat" || dialect === "openai_responses") {
    const path = endpointPathname(
      resolveEndpointPath(endpoint, {
        operation: clientOp,
        upstreamModel,
        isStream,
        pathOverride,
      }),
    );
    if (path && /\/responses\/?$/.test(path)) return "responses";
    if (path && /\/chat\/completions\/?$/.test(path)) return "chat";
    if (dialect === "openai_chat" && clientOp === "responses" && endpoints.responses) {
      if (endpoints.chat ?? endpoints.default) {
        const responses = address(clientOp, isStream, pathOverride);
        if (
          matchesDeclaredAddress(responses, "chat", false) ||
          matchesDeclaredAddress(responses, "chat", true)
        ) {
          return "chat";
        }
      }
      return "responses";
    }
  }
  if (dialect === "anthropic_messages") return "messages";
  if (dialect === "gemini") return "gemini";
  if (dialect === "openai_chat") return "chat";
  if (dialect === "openai_responses") return "responses";
  return null;
}
