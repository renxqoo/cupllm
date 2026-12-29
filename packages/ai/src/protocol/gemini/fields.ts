import type { Loss } from "../ir/loss.ts";
import { isPlainObject } from "../../values/errors.ts";

export const isPresent = (value: unknown): boolean => value !== undefined && value !== null;

export function pickAlias(
  obj: Record<string, unknown>,
  camel: string,
  snake: string,
  label: string,
  unsupported: (field: string) => never,
): unknown {
  if (isPresent(obj[camel]) && isPresent(obj[snake])) {
    unsupported(label);
  }
  return isPresent(obj[camel]) ? obj[camel] : isPresent(obj[snake]) ? obj[snake] : undefined;
}

const GEMINI_CONFIG_KEYS = new Set([
  "maxOutputTokens",
  "max_output_tokens",
  "temperature",
  "topP",
  "top_p",
  "topK",
  "top_k",
  "stopSequences",
  "stop_sequences",
  "responseMimeType",
  "response_mime_type",
  "responseSchema",
  "response_schema",
  "responseJsonSchema",
  "response_json_schema",
  "responseFormat",
  "response_format",
  "thinkingConfig",
  "thinking_config",
  "responseLogprobs",
  "response_logprobs",
  "logprobs",
  "seed",
  "candidateCount",
  "candidate_count",
  "speechConfig",
  "speech_config",
]);

const GEMINI_CONFIG_ALIAS_PAIRS: readonly [string, string][] = [
  ["maxOutputTokens", "max_output_tokens"],
  ["topP", "top_p"],
  ["topK", "top_k"],
  ["stopSequences", "stop_sequences"],
  ["responseMimeType", "response_mime_type"],
  ["responseSchema", "response_schema"],
  ["responseJsonSchema", "response_json_schema"],
  ["responseFormat", "response_format"],
  ["responseLogprobs", "response_logprobs"],
  ["responseModalities", "response_modalities"],
  ["candidateCount", "candidate_count"],
  ["speechConfig", "speech_config"],
];

const GEMINI_DROPPABLE_CONFIG: Readonly<Record<string, string | undefined>> = {
  presencePenalty: "presencePenalty",
  presence_penalty: "presencePenalty",
  frequencyPenalty: "frequencyPenalty",
  frequency_penalty: "frequencyPenalty",
  mediaResolution: "mediaResolution",
  media_resolution: "mediaResolution",
};

function isDefaultGeminiOption(key: string, value: unknown): boolean {
  switch (key) {
    case "responseModalities":
    case "response_modalities":
      return (
        value === null ||
        (Array.isArray(value) && value.every((entry) => ["TEXT", "IMAGE", "AUDIO"].includes(entry)))
      );
    default:
      return false;
  }
}

export function requestsGeminiOutput(
  config: Record<string, unknown>,
  modality: "IMAGE" | "AUDIO",
): boolean {
  const modalities = config.responseModalities ?? config.response_modalities;
  return Array.isArray(modalities) && modalities.includes(modality);
}

export function readGeminiGenerationConfig(
  body: Record<string, unknown>,
  unsupported: (field: string) => never,
): Record<string, unknown> {
  const raw = pickAlias(
    body,
    "generationConfig",
    "generation_config",
    "generationConfig",
    unsupported,
  );
  if (!isPresent(raw)) return {};
  if (!isPlainObject(raw)) unsupported("generationConfig");
  return raw;
}

export function extractGeminiGenerationConfig(
  body: Record<string, unknown>,
  { mode, recordDrop, unsupported }: Loss,
): Record<string, unknown> {
  const config = readGeminiGenerationConfig(body, unsupported);
  for (const key of Object.keys(config)) {
    if (GEMINI_CONFIG_KEYS.has(key) || isDefaultGeminiOption(key, config[key])) continue;
    const droppable = Object.hasOwn(GEMINI_DROPPABLE_CONFIG, key)
      ? GEMINI_DROPPABLE_CONFIG[key]
      : undefined;
    if (mode === "compat" && droppable) {
      recordDrop(`generationConfig.${droppable}`);
      continue;
    }
    unsupported(`generationConfig.${key}`);
  }
  for (const [camel, snake] of GEMINI_CONFIG_ALIAS_PAIRS) {
    if (isPresent(config[camel]) && isPresent(config[snake])) {
      unsupported(`generationConfig.${camel}`);
    }
  }
  return config;
}

export function parseGeminiActionPath(action: string): { model: string; stream: boolean } | null {
  const colon = action.lastIndexOf(":");
  if (colon <= 0) return null;
  const method = action.slice(colon + 1);
  if (method !== "generateContent" && method !== "streamGenerateContent") return null;
  try {
    const model = decodeURIComponent(action.slice(0, colon));
    return model ? { model, stream: method === "streamGenerateContent" } : null;
  } catch {
    return null;
  }
}

export function parseGeminiCountTokensModel(action: string): string | null {
  const colon = action.lastIndexOf(":");
  if (colon <= 0) return null;
  if (action.slice(colon + 1) !== "countTokens") return null;
  try {
    const model = decodeURIComponent(action.slice(0, colon));
    return model || null;
  } catch {
    return null;
  }
}
