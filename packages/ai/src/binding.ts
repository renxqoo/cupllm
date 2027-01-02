import { type ConversionMode } from "./protocol/ir/request.ts";
import { multipartPaths } from "./payload.ts";
import {
  type DeclarativeProviderConfig,
  type ProviderAdapterOverrides,
  type RequestPolicy,
} from "./provider/config.ts";
import { renderEndpointUrl, selectEndpointPath } from "./provider/declarative.ts";
import { joinBase } from "./provider/endpoint-url.ts";
import {
  isValidProviderHeaderName,
  isValidProviderHeaderValue,
  sanitizeProviderHeaders,
} from "./provider/guards.ts";
import {
  mergeOverridesForResolved,
  type MergedProviderOverrides,
} from "./provider/request-config.ts";
import { upstreamProtocolFor } from "./provider/protocol-resolution.ts";
import { type DeclarativeProvider } from "./provider/resolved.ts";
import { getProviderStreamFraming, type ProviderStreamFraming } from "./provider/stream-framing.ts";
import { ModelError } from "./values/errors.ts";
import { type HostedToolDimension, type Operation, type Protocol } from "./values/vocabulary.ts";

export type ProviderTarget = {
  readonly baseUrl: string;
  readonly upstreamModel: string;
  readonly channelAdapterConfig: ProviderAdapterOverrides | undefined;
  readonly routeAdapterOverrides: ProviderAdapterOverrides | undefined;
  readonly requestPolicy: RequestPolicy | undefined;
};

export type ProviderBinding = {
  readonly baseUrl: string;
  readonly upstreamModel: string;
  readonly resolved: DeclarativeProvider;
  readonly overrides: MergedProviderOverrides;
  readonly streamFraming: ProviderStreamFraming;
  readonly extraHeaderEntries: readonly [string, string][];
  readonly extraHeadersValidated: boolean;
  readonly authHeaderValidated: boolean;
  readonly staticEndpoints: Map<string, URL>;
  readonly unaryProtocols: Map<Operation, Protocol | null>;
  readonly streamProtocols: Map<Operation, Protocol | null>;
  readonly conversionMode: ConversionMode;
  readonly requestPolicy: RequestPolicy | undefined;
  readonly payloadPreservesMetering: boolean;
};

export function compileProviderBinding(
  resolved: DeclarativeProvider,
  target: ProviderTarget,
): ProviderBinding {
  const overrides = mergeOverridesForResolved(
    resolved,
    target.upstreamModel,
    target.channelAdapterConfig,
    target.routeAdapterOverrides,
  );
  const sanitized = sanitizeProviderHeaders(overrides.extra_headers);
  const extraHeaderEntries: [string, string][] = [];
  let extraHeadersValidated = true;
  for (const [k, v] of Object.entries(sanitized)) {
    const lower = k.toLowerCase();
    if (!isValidProviderHeaderName(lower) || !isValidProviderHeaderValue(v)) {
      extraHeadersValidated = false;
    }
    extraHeaderEntries.push([lower, v]);
  }
  const cfg = resolved.config;
  const authHeaderValidated =
    cfg.auth.scheme !== "header" ||
    (isValidProviderHeaderName(cfg.auth.header_name.toLowerCase()) &&
      isValidProviderHeaderValue(cfg.auth.prefix ?? ""));
  const payloadPreservesMetering =
    overrides.request_transforms.length === 0 &&
    !overrides.requestRules?.some((rule) => rule.body_transforms?.length) &&
    overrides.binary_response === undefined &&
    (cfg.model_field === undefined || cfg.model_field === null || cfg.model_field === "model") &&
    (cfg.stream_field === undefined || cfg.stream_field === null || cfg.stream_field === "stream");
  const policy = target.requestPolicy;
  return {
    baseUrl: target.baseUrl,
    upstreamModel: target.upstreamModel,
    resolved,
    overrides,
    extraHeaderEntries,
    extraHeadersValidated,
    authHeaderValidated,
    streamFraming: getProviderStreamFraming(resolved.config.stream_framing),
    staticEndpoints: new Map(),
    unaryProtocols: new Map(),
    streamProtocols: new Map(),
    conversionMode: policy?.conversion_mode ?? "strict",
    requestPolicy: policy && Object.keys(policy).length > 0 ? policy : undefined,
    payloadPreservesMetering,
  };
}

export function plannedProtocol(
  plan: ProviderBinding,
  operation: Operation,
  isStream: boolean,
): Protocol | null {
  const map = isStream ? plan.streamProtocols : plan.unaryProtocols;
  const cached = map.get(operation);
  if (cached !== undefined) return cached;
  const protocol = upstreamProtocolFor(
    plan.resolved,
    operation,
    plan.upstreamModel,
    isStream,
    plan.overrides.path_override,
    plan.overrides.query_params,
    plan.overrides.upstream_protocol,
  );
  map.set(operation, protocol);
  return protocol;
}

export function assertProviderDestination(baseUrl: string, url: URL): void {
  if (url.origin !== new URL(baseUrl).origin) {
    throw new ModelError(
      502,
      "invalid_provider_config",
      "Upstream request escaped its configured origin",
    );
  }
}

function declarativeEndpointUrl(
  binding: ProviderBinding,
  config: DeclarativeProviderConfig,
  operation: Operation,
  isStream: boolean,
): URL {
  return renderEndpointUrl({
    baseUrl: binding.baseUrl,
    config,
    operation,
    upstreamModel: binding.upstreamModel,
    isStream,
    ...(binding.overrides.path_override ? { pathOverride: binding.overrides.path_override } : {}),
    extraQuery: binding.overrides.query_params,
  });
}

export function renderDeclarativeEndpoint(
  binding: ProviderBinding,
  config: DeclarativeProviderConfig,
  operation: Operation,
  isStream: boolean,
): URL {
  try {
    return declarativeEndpointUrl(binding, config, operation, isStream);
  } catch (err) {
    throw new ModelError(
      502,
      "provider_adapter_failed",
      err instanceof Error ? err.message : "Failed to render provider endpoint URL",
    );
  }
}

export function renderMultipartEndpoint(
  binding: ProviderBinding,
  operation: keyof typeof multipartPaths,
  isStream: boolean,
): URL {
  const { resolved, overrides } = binding;
  if (
    resolved.config.endpoints[operation] ||
    resolved.config.endpoints.default ||
    overrides.path_override
  ) {
    return renderDeclarativeEndpoint(binding, resolved.config, operation, isStream);
  }
  return joinBase(
    binding.baseUrl,
    selectEndpointPath(overrides.path_override, isStream) ?? multipartPaths[operation],
  );
}

function tryPlannedProtocol(
  binding: ProviderBinding,
  operation: Operation,
  isStream: boolean,
): Protocol | null {
  try {
    return plannedProtocol(binding, operation, isStream);
  } catch {
    return null;
  }
}

export function bindingExtractsHostedTool(
  binding: ProviderBinding,
  operation: Operation,
  toolDim: HostedToolDimension,
  isStream?: boolean,
): boolean {
  const { resolved, overrides } = binding;
  if (overrides.usage_aliases.some((alias) => alias.target === toolDim)) return true;
  const upstreamProto = tryPlannedProtocol(binding, operation, isStream ?? false);
  const usageDialect = resolved.config.usage_dialect;
  if (upstreamProto === "responses" && usageDialect === "openai") return true;
  if (upstreamProto === "messages" && usageDialect === "anthropic")
    return toolDim !== "file_search_calls";
  return upstreamProto === "gemini" && usageDialect === "gemini" && toolDim === "web_fetch_calls";
}

export function bindingUsesSharedConversion(
  binding: ProviderBinding,
  operation: Operation,
  isStream: boolean,
): boolean {
  const protocol = tryPlannedProtocol(binding, operation, isStream);
  return protocol !== null && protocol !== operation;
}
