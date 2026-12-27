import {
  anthropicModelProfiles,
  geminiModelProfiles,
  type ProviderPresetDefinition,
} from "./types.ts";

const azureV1Query = { "api-version": "preview" };

export const azurePreset = {
  key: "azure",
  display_name: "Azure OpenAI",
  category: "cloud_enterprise",
  version: "1.1.0",
  description:
    "Azure OpenAI Service provider with deployment routing, and v1 routes for Responses, images, and audio.",
  default_base_url: "https://resource.openai.azure.com",
  config: {
    base_dialect: "openai_chat",
    usage_dialect: "openai",
    stream_framing: "sse",
    auth: { scheme: "azure_key", default_api_version: "2024-10-21" },
    include_stream_usage_option: true,
    model_profiles: { "*": { input_documents: { responses: ["data"] } } },
    endpoints: {
      responses: { path: "/openai/v1/responses", protocol: "responses", query: azureV1Query },
      images: { path: "/openai/v1/images/generations", query: azureV1Query },
      image_edits: { path: "/openai/v1/images/edits", query: azureV1Query },
      speech: { path: "/openai/v1/audio/speech", query: azureV1Query },
      transcription: { path: "/openai/v1/audio/transcriptions", query: azureV1Query },
      translation: { path: "/openai/v1/audio/translations", query: azureV1Query },
      files: { path: "/openai/v1/files", query: azureV1Query },
      embeddings: { path: "/openai/deployments/${encoded_model}/embeddings" },
      completions: { path: "/openai/deployments/${encoded_model}/completions" },
      default: { path: "/openai/deployments/${encoded_model}/chat/completions" },
    },
  },
} satisfies ProviderPresetDefinition;

export const bedrockPreset = {
  key: "bedrock",
  display_name: "AWS Bedrock",
  category: "cloud_enterprise",
  version: "1.1.0",
  description: "AWS Bedrock Anthropic provider with SigV4 signing and binary eventstream framing.",
  default_base_url: "https://bedrock-runtime.us-east-1.amazonaws.com",
  config: {
    base_dialect: "anthropic_messages",
    requires_signed_thinking: true,
    explicit_cache_control_only: true,
    usage_dialect: "anthropic",
    stream_framing: "bedrock_eventstream",
    auth: { scheme: "aws_sigv4", service: "bedrock" },
    model_field: null,
    stream_field: null,
    model_profiles: { "*": { input_documents: { messages: ["data"] } } },
    request_transforms: [
      { op: "drop", path: "model" },
      { op: "drop", path: "stream" },
      { op: "force_set", path: "anthropic_version", value: "bedrock-2023-05-31" },
    ],
    endpoints: {
      default: {
        path: "/model/${encoded_model}/invoke",
        stream_path: "/model/${encoded_model}/invoke-with-response-stream",
      },
    },
  },
} satisfies ProviderPresetDefinition;

export const vertexPreset = {
  key: "vertex",
  display_name: "Google Vertex AI",
  category: "cloud_enterprise",
  version: "1.2.0",
  description: "Google Cloud Vertex AI Gemini provider with OAuth2 service-account token exchange.",
  default_base_url: "https://us-central1-aiplatform.googleapis.com",
  config: {
    base_dialect: "gemini",
    usage_dialect: "gemini",
    stream_framing: "sse",
    auth: { scheme: "gcp_vertex_oauth" },
    model_field: null,
    stream_field: null,
    model_profiles: geminiModelProfiles,
    endpoints: {
      default: {
        path: "/models/${encoded_model}:generateContent",
        stream_path: "/models/${encoded_model}:streamGenerateContent",
        stream_query: { alt: "sse" },
      },
    },
  },
} satisfies ProviderPresetDefinition;

export const vertexAnthropicPreset = {
  key: "vertex_anthropic",
  display_name: "Anthropic on Vertex AI",
  category: "cloud_enterprise",
  version: "1.0.0",
  description:
    "Claude models on Google Cloud Vertex AI. Set the base URL up to publishers/anthropic for your project and location.",
  default_base_url: "https://aiplatform.googleapis.com",
  config: {
    base_dialect: "anthropic_messages",
    requires_signed_thinking: true,
    explicit_cache_control_only: true,
    usage_dialect: "anthropic",
    stream_framing: "sse",
    auth: { scheme: "gcp_vertex_oauth" },
    model_field: null,
    model_profiles: anthropicModelProfiles(["data"]),
    request_transforms: [
      { op: "force_set", path: "anthropic_version", value: "vertex-2023-10-16" },
    ],
    endpoints: {
      default: {
        path: "/models/${encoded_model}:rawPredict",
        stream_path: "/models/${encoded_model}:streamRawPredict",
      },
    },
  },
} satisfies ProviderPresetDefinition;

export const CLOUD_ENTERPRISE_PRESETS: readonly ProviderPresetDefinition[] = [
  azurePreset,
  bedrockPreset,
  vertexPreset,
  vertexAnthropicPreset,
];
