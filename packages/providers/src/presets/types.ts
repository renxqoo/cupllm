import type {
  BodyTransformRule,
  DeclarativeProviderConfig,
  ProviderModelProfile,
  ReasoningProfile,
} from "@gateway/ai";

export type ProviderCategory =
  "global_frontier" | "cloud_enterprise" | "china_frontier" | "inference_cloud" | "generic";

export type ProviderPresetDefinition = {
  readonly key: string;
  readonly display_name: string;
  readonly category: ProviderCategory;
  readonly version: string;
  readonly description: string;
  readonly default_base_url: string;
  readonly config: DeclarativeProviderConfig;
};

export type ProviderPreset = ProviderPresetDefinition & {
  readonly digest: string;
};

export const OPENAI_CHAT_ENDPOINTS: DeclarativeProviderConfig["endpoints"] = {
  chat: { path: "/v1/chat/completions" },
  embeddings: { path: "/v1/embeddings" },
  moderations: { path: "/v1/moderations" },
  completions: { path: "/v1/completions" },
  images: { path: "/v1/images/generations" },
  image_edits: { path: "/v1/images/edits" },
  speech: { path: "/v1/audio/speech" },
  transcription: { path: "/v1/audio/transcriptions" },
  translation: { path: "/v1/audio/translations" },
  files: { path: "/v1/files" },
  batches: { path: "/v1/batches" },
  default: { path: "/v1/chat/completions" },
};

export const OPENAI_STANDARD_ENDPOINTS: DeclarativeProviderConfig["endpoints"] = {
  ...OPENAI_CHAT_ENDPOINTS,
  responses: { path: "/v1/responses" },
  videos: { path: "/v1/videos" },
};

export const MAX_COMPLETION_TO_MAX_TOKENS_TRANSFORMS: BodyTransformRule[] = [
  { op: "rename", from: "max_completion_tokens", to: "max_tokens", overwrite: false },
  { op: "drop", path: "max_completion_tokens" },
];

type DocumentSources = NonNullable<
  NonNullable<ProviderModelProfile["input_documents"]>["messages"]
>;

const claude46: ProviderModelProfile = {
  reasoning: { kind: "effort", adaptive: true, values: ["none", "low", "medium", "high", "max"] },
};

const claudeEfforts = ["low", "medium", "high", "xhigh", "max"];
const claudeFixedSampling = {
  blocked_parameters: ["top_k"],
  parameter_ranges: {
    temperature: { minimum: 1, maximum: 1 },
    top_p: { minimum: 0.99, maximum: 0.99 },
  },
};
const claudeAdaptive: ProviderModelProfile = {
  reasoning: { kind: "effort", adaptive: true, values: ["none", ...claudeEfforts] },
  parameters: { messages: claudeFixedSampling },
};
const claudeAlwaysThinking: ProviderModelProfile = {
  reasoning: { kind: "effort", adaptive: true, values: claudeEfforts },
  parameters: { messages: claudeFixedSampling },
};
const claudeAutoToolsOnly: ProviderModelProfile = {
  ...claudeAlwaysThinking,
  parameters: {
    messages: {
      ...claudeFixedSampling,
      parameter_values: { "tool_choice.type": ["auto", "none"] },
    },
  },
};
const claudeOpus45: ProviderModelProfile = {
  reasoning: { kind: "effort", adaptive: false, values: ["none", "low", "medium", "high"] },
};
const claudeHaiku45: ProviderModelProfile = {
  reasoning: {
    kind: "budget",
    minimum: 1024,
    can_disable: true,
    budgets: { low: 1024, medium: 2048, high: 4096 },
  },
};

const claudeProfiles: Record<string, ProviderModelProfile> = {
  "claude-haiku-4-5": claudeHaiku45,
  "claude-haiku-4-5-20251001": claudeHaiku45,
  "claude-haiku-4-5@20251001": claudeHaiku45,
  "claude-opus-4-5": claudeOpus45,
  "claude-opus-4-5-20251101": claudeOpus45,
  "claude-opus-4-5@20251101": claudeOpus45,
  "claude-opus-4-7": claudeAdaptive,
  "claude-opus-4-8": claudeAdaptive,
  "claude-opus-5": claudeAdaptive,
  "claude-sonnet-5": claudeAdaptive,
  "claude-haiku-5-5": claudeAdaptive,
  "claude-fable-5": claudeAlwaysThinking,
  "claude-mythos-5": claudeAlwaysThinking,
  "claude-fable-5-1": claudeAutoToolsOnly,
  "claude-mythos-5-1": claudeAutoToolsOnly,
  "claude-fable-5-2": claudeAutoToolsOnly,
  "claude-mythos-5-2": claudeAutoToolsOnly,
  "claude-sonnet-5-5": claudeAutoToolsOnly,
  "claude-sonnet-5-6": claudeAutoToolsOnly,
  "claude-opus-5-6": claudeAutoToolsOnly,
};

export function anthropicModelProfiles(
  documents: DocumentSources,
): Record<string, ProviderModelProfile> {
  return {
    "*": { input_documents: { messages: documents } },
    ...claudeProfiles,
    "claude-sonnet-4-6": claude46,
    "claude-opus-4-6": claude46,
    "claude-opus-5-5": {
      reasoning: { kind: "effort", values: ["low", "medium", "high", "xhigh", "max"] },
      parameters: {
        messages: {
          blocked_parameters: ["temperature", "top_p", "top_k"],
          parameter_values: { "tool_choice.type": ["auto", "none"], "thinking.type": ["adaptive"] },
        },
      },
    },
  };
}

const level = (values: string[]): ReasoningProfile => ({ kind: "level", values });
const standardLevels = level(["low", "medium", "high"]);
const minimalLevels = level(["minimal", "low", "medium", "high"]);
const extendedLevels = level(["low", "medium", "high", "xhigh"]);
const budget = (minimum: number, can_disable: boolean): ReasoningProfile => ({
  kind: "budget",
  minimum,
  can_disable,
  budgets: { low: 1024, medium: 2048, high: 4096 },
});

const geminiReasoning = new Map<string, ReasoningProfile>([
  ["gemini-3-pro-preview", level(["low", "high"])],
  ["gemini-3-flash-preview", minimalLevels],
  ["gemini-3.1-pro-preview", standardLevels],
  ["gemini-3.1-flash-lite", minimalLevels],
  ["gemini-3.5-flash", minimalLevels],
  ["gemini-3.5-flash-lite", minimalLevels],
  ["gemini-3.6-flash", minimalLevels],
  ["gemini-3.7-flash", standardLevels],
  ["gemini-3.8-flash", standardLevels],
  ["gemini-4-carbon", standardLevels],
  ["gemini-4-argon", standardLevels],
  ["gemini-4-neon", extendedLevels],
  ["gemini-4-hydrogen", extendedLevels],
  ["gemini-2.5-flash", budget(1, true)],
  ["gemini-2.5-flash-lite", budget(512, true)],
  ["gemini-2.5-pro", budget(128, false)],
]);

const thinkingBudgetPaths = ["generationConfig", "generation_config"].flatMap((generation) =>
  ["thinkingConfig", "thinking_config"].flatMap((thinking) =>
    ["thinkingBudget", "thinking_budget"].map((field) => `${generation}.${thinking}.${field}`),
  ),
);

function geminiBudgetParameters(maximum: number) {
  return {
    gemini: {
      parameter_ranges: Object.fromEntries(thinkingBudgetPaths.map((path) => [path, { maximum }])),
    },
  } satisfies NonNullable<ProviderModelProfile["parameters"]>;
}

const gemini4Parameters = { gemini: { blocked_parameters: thinkingBudgetPaths } };
const geminiFlashBudget = geminiBudgetParameters(24576);
const geminiProBudget = geminiBudgetParameters(32768);
const geminiBudgetLimits = new Map([
  ["gemini-2.5-flash", geminiFlashBudget],
  ["gemini-2.5-flash-lite", geminiFlashBudget],
  ["gemini-2.5-pro", geminiProBudget],
]);

function geminiModelProfile(name: string, reasoning: ReasoningProfile): ProviderModelProfile {
  const parameters = name.startsWith("gemini-4-")
    ? gemini4Parameters
    : geminiBudgetLimits.get(name);
  return { reasoning, ...(parameters ? { parameters } : {}) };
}

export const geminiModelProfiles: Record<string, ProviderModelProfile> = {
  "*": {
    input_documents: { gemini: ["data", "url"] },
    input_audio_formats: { gemini: ["wav", "mp3"] },
    input_videos: { gemini: ["data", "url"] },
  },
  ...Object.fromEntries(
    [...geminiReasoning].flatMap(([name, reasoning]) => {
      const profile = geminiModelProfile(name, reasoning);
      return [
        [name, profile],
        [`models/${name}`, profile],
      ];
    }),
  ),
};
