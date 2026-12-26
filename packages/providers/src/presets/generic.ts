import {
  MAX_COMPLETION_TO_MAX_TOKENS_TRANSFORMS,
  OPENAI_CHAT_ENDPOINTS,
  OPENAI_STANDARD_ENDPOINTS,
  type ProviderPresetDefinition,
} from "./types.ts";

export const ollamaPreset = {
  key: "ollama",
  display_name: "Ollama (Local)",
  category: "generic",
  version: "1.0.0",
  description: "Ollama local/self-hosted OpenAI-compatible provider.",
  default_base_url: "http://127.0.0.1:11434",
  config: {
    base_dialect: "openai_chat",
    usage_dialect: "openai",
    stream_framing: "sse",
    auth: { scheme: "bearer" },
    include_stream_usage_option: true,
    request_transforms: MAX_COMPLETION_TO_MAX_TOKENS_TRANSFORMS,
    endpoints: OPENAI_STANDARD_ENDPOINTS,
  },
} satisfies ProviderPresetDefinition;

export const openaiCompatiblePreset = {
  key: "openai_compatible",
  display_name: "OpenAI Compatible",
  category: "generic",
  version: "1.0.0",
  description: "Generic OpenAI-compatible HTTP provider template.",
  default_base_url: "https://api.openai.com",
  config: {
    base_dialect: "openai_chat",
    usage_dialect: "openai",
    stream_framing: "sse",
    auth: { scheme: "bearer" },
    endpoints: OPENAI_CHAT_ENDPOINTS,
    include_stream_usage_option: true,
  },
} satisfies ProviderPresetDefinition;

export const httpApiPreset = {
  key: "http_api",
  display_name: "HTTP API",
  category: "generic",
  version: "1.0.0",
  description: "Any HTTP API, for services whose endpoints the operator defines.",
  default_base_url: "https://api.example.com",
  config: {
    base_dialect: "passthrough",
    usage_dialect: "custom",
    auth: { scheme: "bearer" },
    endpoints: { services: { path: "/" } },
  },
} satisfies ProviderPresetDefinition;

export const GENERIC_PRESETS: readonly ProviderPresetDefinition[] = [
  ollamaPreset,
  openaiCompatiblePreset,
  httpApiPreset,
];
