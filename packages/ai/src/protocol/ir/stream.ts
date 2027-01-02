import type { ModelError } from "../../values/errors.ts";
import type { Usage } from "../../values/vocabulary.ts";
import type { Adaptations } from "./adaptations.ts";
import type { ToolBindings, ToolNames } from "./request.ts";
import type { UrlCitation } from "../shared/citations.ts";
import type { StreamOutput } from "../shared/stream-output.ts";
import type { PlaintextStats } from "../usage/plaintext.ts";
import type { StreamUsage } from "../usage/stream.ts";
import type { SSEEvent } from "../wire/sse.ts";
import type {
  CodeRun,
  GeneratedFile,
  GeneratedAudio,
  GeneratedImage,
  TokenLogprob,
} from "./output-details.ts";
import type { Finish } from "./finish.ts";
import type { ThinkingDisplay } from "./request.ts";

export interface StreamDelta {
  type: "text" | "reasoning" | "tool" | "refusal" | "search" | "code" | "files" | "image" | "audio";
  index: number;
  text: string;
  textField?: object;
  toolOrder?: number;
  id?: string;
  name?: string;
  signature?: string;
  redacted?: string;
  query?: string;
  code?: CodeRun;
  files?: GeneratedFile[];
  image?: GeneratedImage;
  audio?: GeneratedAudio;
  logprobs?: TokenLogprob[];
}

const detailTypes = new Set<StreamDelta["type"]>(["search", "code", "files", "image", "audio"]);

export function isDetailDelta({ type }: StreamDelta): boolean {
  return detailTypes.has(type);
}

export type StreamTool = { id: string; name: string; args: string };

export type StreamNonTextOutput = { audio?: true; image?: true; other?: true };

export type ToolDelivery = "interleaved" | "closed" | "whole";

export interface StreamSink {
  tool(sourceIndex: number): StreamTool | undefined;
  retainCitation(citation: UrlCitation): void;
}

export interface StreamDecoderContext {
  readonly adaptations: Adaptations;
  readonly candidate: number;
  readonly sink: StreamSink | undefined;
  readonly toolNames: ToolNames | undefined;
  readonly observed: PlaintextStats;
  readonly metering: StreamUsage;
  readonly maxAggregate: number;
  readonly reasoningPath: readonly string[] | undefined;
  readonly thinkingDisplay: ThinkingDisplay | undefined;
}

export interface DecodedStreamEvent {
  terminal: boolean;
  hasSourceText: boolean;
  hasChatTool?: boolean;
  hasNamedTool?: boolean;
  addsThought: boolean;
  nonTextOutput?: StreamNonTextOutput;
  ignoreOutputUsage?: boolean;
  usageDelta?: boolean;
  finish?: Finish | undefined;
  truncatedTools?: number[];
  closedBlock?: number;
}

export interface StreamDecoder {
  providerError?(rawType: string, body: Record<string, unknown>): ModelError | undefined;
  decode(
    event: SSEEvent,
    body: Record<string, unknown>,
    rawType: string,
    trackSourceContent: boolean,
    pushDelta: (delta: StreamDelta) => void,
  ): DecodedStreamEvent;
  citations(): readonly UrlCitation[] | undefined;
}

export interface StreamWriterContext {
  readonly candidate: number;
  readonly id: string;
  readonly model: string;
  readonly created: number;
  readonly delivery: ToolDelivery;
  readonly signsReasoning: boolean;
  readonly output: StreamOutput;
  readonly includeChatUsage: boolean;
  readonly estimatedInputTokens: number | undefined;
  readonly eagerInputTools: ReadonlySet<string> | undefined;
  readonly toolBindings: ToolBindings | undefined;
}

export interface StreamWriter {
  start(usage: Usage | undefined): Uint8Array[];
  write(delta: StreamDelta): Uint8Array[];
  tool(sourceIndex: number): StreamTool | undefined;
  truncateTool?(sourceIndex: number): void;
  closeTool?(sourceIndex: number): Uint8Array[];
  complete(
    finish: Finish,
    readUsage: () => Usage | undefined,
    citations: readonly UrlCitation[],
    endsStream: boolean,
  ): Uint8Array[];
}

export interface StreamCodec {
  readonly delivery: ToolDelivery;
  readonly signsReasoning: boolean;
  readonly endsWithSentinel: boolean;
  readonly holdsTerminal: boolean;
  readonly allowsTrailer: boolean;
  readonly repeatsOutput: boolean;
  hasNativePayload(
    type: string,
    body: Record<string, unknown>,
    reasoningPath?: readonly string[],
  ): StreamNonTextOutput | undefined;
  hasNonTextOutput(type: string, body: Record<string, unknown>): boolean;
  createDecoder(ctx: StreamDecoderContext): StreamDecoder;
  createWriter(ctx: StreamWriterContext): StreamWriter;
}
