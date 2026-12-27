import type { Usage } from "../../values/vocabulary.ts";
import type { Adaptations } from "./adaptations.ts";
import type { ToolBindings } from "./request.ts";
import type {
  CodeRun,
  GeneratedFile,
  GeneratedAudio,
  GeneratedImage,
  TokenLogprob,
} from "./output-details.ts";
import type { Finish } from "./finish.ts";
import type { Part, ThinkingDisplay } from "./request.ts";

export type TextOutputPart = Extract<Part, { type: "text" }> & {
  annotations?: unknown[];
  logprobs?: TokenLogprob[];
};

export type OutputPart =
  | Extract<Part, { type: "reasoning" | "call" | "refusal" }>
  | TextOutputPart
  | { type: "search"; id: string; query: string }
  | ({ type: "code" } & CodeRun)
  | { type: "files"; files: GeneratedFile[] }
  | ({ type: "image" } & GeneratedImage)
  | ({ type: "audio" } & GeneratedAudio);

export interface CompletionCandidate {
  index?: number | undefined;
  parts: OutputPart[];
  finish: Finish;
}

export interface Completion extends CompletionCandidate {
  id: string;
  alternatives?: CompletionCandidate[];
  usage: Usage | undefined;
}

export interface ResponseDecodeOptions {
  readonly adaptations: Adaptations;
  readonly reasoningPath?: readonly string[] | undefined;
  readonly thinkingDisplay?: ThinkingDisplay | undefined;
}

export interface ResponseEncodeContext {
  readonly adaptations: Adaptations;
  readonly model: string;
  readonly created: number;
  readonly audioFormat?: string | undefined;
  readonly toolBindings?: ToolBindings | undefined;
}

export interface ResponseCodec {
  decode(
    body: Record<string, unknown>,
    items: readonly unknown[],
    options: ResponseDecodeOptions,
  ): { parts: OutputPart[]; finish?: Finish | undefined };
  encode(completion: Completion, ctx: ResponseEncodeContext): Record<string, unknown>;
}

export function newCallId(): string {
  return `call_${crypto.randomUUID()}`;
}
