import { sanitizeProviderHeaders, type DeclarativeProviderConfig } from "@gateway/ai";
import {
  GatewayError,
  geminiModelRoutePrefixes,
  modelContextWindowSchema,
  publicInferencePaths,
} from "@gateway/contracts";
import {
  authenticatesWithKey,
  joinProviderUrl,
  sendProbe,
  type ChannelProbeInput,
  type ProbeAnswer,
  type ProbeRequest,
} from "./probe-http.ts";
import { resolveChannelProvider } from "./resolve.ts";

export type ChannelConnectionTestResult = {
  readonly ok: boolean;
  readonly http_status: number | null;
  readonly latency_ms: number;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly models_count: number | null;
  readonly tested_at: string;
};

export type DiscoveredChannelModel = {
  readonly upstream_model_id: string;
  readonly suggested_public_id: string;
  readonly display_name: string;
  readonly provider_family: string;
  readonly capabilities: readonly string[];
  readonly context_window: number;
  readonly max_output_tokens: number;
};

function finalizeDerivedModelListPath(
  config: DeclarativeProviderConfig,
  derivedPath: string,
): string {
  if (!derivedPath.includes("${")) return derivedPath;
  if (config.auth.scheme === "azure_key" || derivedPath.startsWith("/openai/")) {
    return "/openai/models";
  }
  return "/v1/models";
}

function deriveModelListPath(config: DeclarativeProviderConfig): {
  path: string;
  originRelative: boolean;
} {
  if (config.model_list_probe?.path) {
    return {
      path: config.model_list_probe.path,
      originRelative: config.model_list_probe.origin_relative === true,
    };
  }
  if (config.base_dialect === "gemini") {
    const defaultPath =
      config.endpoints.default?.path ?? "/v1beta/models/${encoded_model}:generateContent";
    const idx = defaultPath.indexOf("/models/");
    if (idx >= 0) {
      return {
        path: finalizeDerivedModelListPath(config, `${defaultPath.slice(0, idx)}/models`),
        originRelative: false,
      };
    }
    return { path: "/v1beta/models", originRelative: false };
  }
  const chatPath = config.endpoints.chat?.path ?? config.endpoints.default?.path ?? "";
  if (chatPath.endsWith("/chat/completions")) {
    return {
      path: finalizeDerivedModelListPath(
        config,
        `${chatPath.slice(0, -"/chat/completions".length)}/models`,
      ),
      originRelative: false,
    };
  }
  return { path: "/v1/models", originRelative: false };
}

function modelListRequest(
  input: ChannelProbeInput,
): { readonly request: ProbeRequest; readonly providerFamily: string } | null {
  const resolved = resolveChannelProvider(input.providerPreset, {
    base_url: input.baseUrl,
    routing_policy: input.routingPolicy,
  });
  if (!resolved) return null;
  const { config } = resolved.provider;
  const auth = config.model_list_probe?.auth ?? config.auth;
  if (config.base_dialect === "passthrough" || !authenticatesWithKey(auth)) return null;
  const { path, originRelative } = deriveModelListPath(config);
  return {
    providerFamily: resolved.preset.key,
    request: {
      url: joinProviderUrl(resolved.baseUrl, path, originRelative),
      method: "GET",
      headers: { accept: "application/json", ...sanitizeProviderHeaders(config.extra_headers) },
      auth,
    },
  };
}

function chatRequest(input: ChannelProbeInput, model: string): ProbeRequest | null {
  const resolved = resolveChannelProvider(input.providerPreset, {
    base_url: input.baseUrl,
    routing_policy: input.routingPolicy,
  });
  if (!resolved) return null;
  const { config } = resolved.provider;
  const { endpoints } = config;
  const chat = endpoints.chat?.path ?? endpoints.default?.path;
  const message = { role: "user", content: "ping" };
  const [path, body] =
    config.base_dialect === "anthropic_messages"
      ? [
          endpoints.messages?.path ?? chat ?? publicInferencePaths.messages,
          { model, max_tokens: 1, messages: [message] },
        ]
      : config.base_dialect === "openai_responses"
        ? [
            endpoints.responses?.path ?? chat ?? publicInferencePaths.responses,
            { model, max_output_tokens: 1, input: "ping" },
          ]
        : config.base_dialect === "gemini"
          ? [
              endpoints.gemini?.path ??
                endpoints.default?.path ??
                geminiModelRoutePrefixes[0] + "${encoded_model}:generateContent",
              { contents: [{ role: "user", parts: [{ text: "ping" }] }] },
            ]
          : [chat ?? publicInferencePaths.chat, { model, max_tokens: 1, messages: [message] }];
  const encoded = encodeURIComponent(model);
  const relative = path.replaceAll("${encoded_model}", encoded).replaceAll("${model}", encoded);
  return {
    url: joinProviderUrl(resolved.baseUrl, relative),
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      ...sanitizeProviderHeaders(config.extra_headers),
    },
    body: JSON.stringify(body),
    auth: config.auth,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readTokenCount(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value);
  return undefined;
}

function readContextWindow(value: unknown): number | undefined {
  const count = readTokenCount(value);
  return count === undefined ? undefined : modelContextWindowSchema.safeParse(count).data;
}

function readOutputLimit(value: unknown): number | undefined {
  const count = readTokenCount(value);
  if (count === undefined) return undefined;
  const rounded = Math.trunc(count);
  return rounded >= 1 && rounded <= 10_000_000 ? rounded : undefined;
}

function inferModelCapabilities(id: string, raw: Record<string, unknown>): string[] {
  if (Array.isArray(raw.capabilities)) {
    const explicit = raw.capabilities
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim().toLowerCase());
    if (explicit.length > 0) return [...new Set(explicit)];
  }
  const lower = id.toLowerCase();
  const caps = new Set<string>();
  if (/(?:^|[/_-])embed(?:ding)?/.test(lower)) {
    caps.add("embeddings");
  } else if (lower.includes("rerank")) {
    caps.add("rerank");
  } else if (/(?:dall-e|imagen|flux|midjourney|image-gen|gpt-image)/.test(lower)) {
    caps.add("images");
  } else if (/(?:sora|veo|video|kling|runway|seedance)/.test(lower)) {
    caps.add("videos");
  } else if (/(?:whisper|transcrib|stt)/.test(lower)) {
    caps.add("transcription");
  } else if (/(?:tts|speech|voice)/.test(lower)) {
    caps.add("speech");
  } else if (lower.includes("moderation")) {
    caps.add("moderations");
  } else {
    caps.add("chat");
  }
  if (
    /(?:reasoner|thinking|deepseek-r1|(?:^|[/_-])o[134](?:$|[._-]))/.test(lower) ||
    raw.reasoning === true
  ) {
    caps.add("thinking");
  }
  const methods = raw.supportedGenerationMethods;
  if (Array.isArray(methods)) {
    if (methods.includes("embedContent")) caps.add("embeddings");
    if (methods.includes("generateContent")) caps.add("chat");
  }
  return [...caps];
}

function parseDiscoveredModelsPayload(
  payload: unknown,
  defaultFamily: string,
): DiscoveredChannelModel[] {
  const root = asRecord(payload);
  let rawEntries: unknown[] = [];
  if (Array.isArray(payload)) {
    rawEntries = payload;
  } else if (root && Array.isArray(root.data)) {
    rawEntries = root.data;
  } else if (root && Array.isArray(root.models)) {
    rawEntries = root.models;
  }

  const seen = new Set<string>();
  const out: DiscoveredChannelModel[] = [];

  for (const item of rawEntries) {
    const rec = asRecord(item);
    if (!rec) continue;
    const rawId =
      typeof rec.id === "string" && rec.id.trim().length > 0
        ? rec.id.trim()
        : typeof rec.name === "string" && rec.name.trim().length > 0
          ? rec.name.trim()
          : null;
    if (!rawId) continue;

    const normalizedId = rawId.startsWith("models/") ? rawId.slice("models/".length) : rawId;
    if (!normalizedId || normalizedId.length > 200 || seen.has(normalizedId)) continue;
    seen.add(normalizedId);

    const suggestedPublicId = normalizedId.slice(0, 150);
    const displayNameRaw =
      (typeof rec.display_name === "string" && rec.display_name.trim()) ||
      (typeof rec.displayName === "string" && rec.displayName.trim()) ||
      (typeof rec.name === "string" && !rec.name.startsWith("models/") && rec.name.trim()) ||
      suggestedPublicId;
    const displayName = displayNameRaw.slice(0, 150);

    const ownedBy =
      typeof rec.owned_by === "string" && rec.owned_by.trim().length > 0
        ? rec.owned_by.trim()
        : null;
    const slashPrefix = normalizedId.includes("/") ? normalizedId.split("/", 1)[0]?.trim() : null;
    const providerFamily = (ownedBy || slashPrefix || defaultFamily).slice(0, 64);

    const topProvider = asRecord(rec.top_provider);
    const contextWindow =
      readContextWindow(rec.context_window) ??
      readContextWindow(rec.context_length) ??
      readContextWindow(rec.inputTokenLimit) ??
      readContextWindow(rec.max_context_length) ??
      128_000;
    const maxOutputTokens =
      readOutputLimit(rec.max_output_tokens) ??
      readOutputLimit(rec.outputTokenLimit) ??
      readOutputLimit(topProvider?.max_completion_tokens) ??
      readOutputLimit(rec.max_completion_tokens) ??
      8_192;

    out.push({
      upstream_model_id: normalizedId,
      suggested_public_id: suggestedPublicId,
      display_name: displayName,
      provider_family: providerFamily,
      capabilities: inferModelCapabilities(normalizedId, rec),
      context_window: contextWindow,
      max_output_tokens: maxOutputTokens,
    });
  }

  return out;
}

function countModelsInPayload(payload: unknown): number | null {
  if (Array.isArray(payload)) return payload.length;
  const rec = asRecord(payload);
  if (!rec) return null;
  if (Array.isArray(rec.data)) return rec.data.length;
  if (Array.isArray(rec.models)) return rec.models.length;
  return null;
}

function testResult(
  answer: ProbeAnswer | null,
  unsupported: { readonly code: string; readonly message: string },
  modelsCount: number | null = null,
): ChannelConnectionTestResult {
  const error = answer ? answer.error : unsupported;
  return {
    ok: error === null,
    http_status: answer?.httpStatus ?? null,
    latency_ms: answer?.latencyMs ?? 0,
    error_code: error?.code ?? null,
    error_message: error?.message ?? null,
    models_count: error ? null : modelsCount,
    tested_at: new Date().toISOString(),
  };
}

export async function testChannelConnection(
  input: ChannelProbeInput,
): Promise<ChannelConnectionTestResult> {
  const target = modelListRequest(input);
  const answer = target && (await sendProbe(input, target.request));
  return testResult(
    answer,
    {
      code: "unsupported_probe_auth",
      message: `Provider preset ${input.providerPreset} does not support model-list probing`,
    },
    countModelsInPayload(answer?.payload),
  );
}

export async function testChannelChat(
  input: ChannelProbeInput,
  model: string,
): Promise<ChannelConnectionTestResult> {
  const request = chatRequest(input, model);
  return testResult(request && (await sendProbe(input, request)), {
    code: "unsupported_probe_provider",
    message: `Unknown provider preset: ${input.providerPreset}`,
  });
}

export async function discoverChannelModels(
  input: ChannelProbeInput,
): Promise<DiscoveredChannelModel[]> {
  const target = modelListRequest(input);
  if (!target)
    throw new GatewayError(
      400,
      "unsupported_discovery_provider",
      `Provider preset ${input.providerPreset} does not support model discovery`,
    );
  const { payload, error } = await sendProbe(input, target.request);
  if (error) throw new GatewayError(502, "upstream_discovery_failed", error.message);
  if (payload === undefined)
    throw new GatewayError(
      502,
      "upstream_discovery_invalid_json",
      "Upstream model list response was not valid JSON",
    );
  return parseDiscoveredModelsPayload(payload, target.providerFamily);
}
