import { type ReasoningProfile } from "../../provider/config.ts";
import { type AudioInputFormat, type DocumentSourceKind } from "../../values/vocabulary.ts";

export type ToolIdentity =
  | { type: "function_call" | "custom_tool_call"; name: string; namespace?: string }
  | { type: "legacy_function_call"; name: string }
  | { type: "tool_search_call" };

export type ToolBindings = ReadonlyMap<string, ToolIdentity>;

export type ConversionMode = "strict" | "compat";

export type ThinkingDisplay = "summarized" | "omitted";

export type DecodeRequestOptions = {
  diagnosticField?: string;
  thinkingWithEffort?: { prefixReasoningHistory: boolean };
  mode?: ConversionMode;
  onFieldDropped?: (field: string, metricField?: string) => void;
  onFieldRejected?: (field: string) => void;
};

export type EncodeRequestOptions = {
  mode?: ConversionMode;
  onFieldDropped?: (field: string, metricField?: string) => void;
  onFieldRejected?: (field: string) => void;
  droppedFields?: string[];
  defaultMaxTokens?: number;
  audioInputFormats?: readonly AudioInputFormat[];
  documentInput?: readonly DocumentSourceKind[];
  videoInput?: readonly DocumentSourceKind[];
  reasoningProfile?: ReasoningProfile;
  reasoningField?: string;
  onToolNames?: (names: ToolNames) => void;
};

export type CacheControl = { type: "ephemeral"; ttl?: "5m" | "1h" };

export type DocumentPart = { type: "document"; url: string; title?: string; context?: string };

export type ToolResultBlock =
  | { type: "text"; text: string }
  | { type: "image"; url: string; mime: string; detail?: "low" | "high" }
  | DocumentPart;

type ToolResultContent =
  { content: unknown; blocks?: never } | { blocks: ToolResultBlock[]; content?: never };

export type Part = (
  | ToolResultBlock
  | AudioInputPart
  | VideoInputPart
  | { type: "refusal"; text: string }
  | { type: "reasoning"; text: string; signature?: string; redacted?: string }
  | { type: "call"; id: string; name: string; arguments: string }
  | ({ type: "result"; id: string; name: string } & ToolResultContent)
) & { cacheControl?: CacheControl };

export interface Message {
  role: "system" | "developer" | "user" | "assistant";
  parts: Part[];
}

export interface Tool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  strict?: boolean;
  eagerInputStreaming?: boolean;
  cacheControl?: CacheControl;
}

type OutputFormat =
  | { type: "json_object"; needsInstruction?: true }
  | {
      type: "json_schema";
      schema: Record<string, unknown>;
      name?: string;
      description?: string;
      strict?: boolean;
    };

export interface NormalRequest {
  prefixReasoningHistory?: true;
  toolBindings?: ToolBindings;
  messages: Message[];
  tools: Tool[];
  webSearch?: WebSearch;
  codeExecution?: { forced?: true };
  imageOutput?: true;
  audioOutput?: AudioOutput;
  logprobs?: { top: number };
  verbosity?: { level: string; field: string };
  candidates?: number;
  stream: boolean;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  seed?: number;
  stop?: string[];
  parallelToolCalls?: boolean;
  promptCacheKey?: string | null;
  reasoningEffort?: string;
  reasoningEffortField?: string;
  adaptiveThinking?: true;
  thinkingDisplay?: ThinkingDisplay;
  geminiThinking?: GeminiThinkingConfig;
  toolChoice?: "auto" | "none" | "required" | { name: string };
  outputFormat?: OutputFormat;
  droppedFields?: string[];
}

export type VideoInputPart = { type: "video"; url: string; mime: string };

export type AudioOutput = { voice?: string; format: string };

export type AudioInputPart = { type: "audio"; format: AudioInputFormat; data: string };

export const geminiThinkingLevels = ["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"] as const;

type GeminiThinkingLevel = (typeof geminiThinkingLevels)[number];

export type GeminiThinkingConfig = {
  thinkingLevel?: GeminiThinkingLevel;
  thinkingBudget?: number;
  includeThoughts?: boolean;
};

export const locationFields = ["country", "region", "city", "timezone"] as const;

export type SearchLocation = Partial<Record<(typeof locationFields)[number], string>>;

export type WebSearch = {
  maxUses?: number;
  allowedDomains?: string[];
  blockedDomains?: string[];
  location?: SearchLocation;
  contextSize?: string;
  forced?: true;
};

export type ToolNames = ReadonlyMap<string, string>;
