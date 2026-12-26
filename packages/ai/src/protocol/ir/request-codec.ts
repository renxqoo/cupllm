import type { Loss } from "./loss.ts";
import type {
  DecodeRequestOptions,
  EncodeRequestOptions,
  Message,
  NormalRequest,
  Part,
} from "./request.ts";

type JsonObject = Record<string, unknown>;
type KeyCheck = (value: JsonObject, allowed: readonly string[], path: string) => void;
type AddMessage = (role: unknown, parts: Part[], merge?: "assistant" | "tool_results") => void;

export interface RequestDecodeContext extends Loss {
  readonly options: DecodeRequestOptions;
  readonly result: NormalRequest;
  list(value: unknown): unknown[];
  onlyKeys: KeyCheck;
  onlyMessageKeys: KeyCheck;
  append: AddMessage;
  add: AddMessage;
}

export interface RequestEncodeContext extends Loss {
  readonly model: string;
  readonly options: EncodeRequestOptions;
}

export interface RequestLimits {
  readonly toolName: { readonly pattern: RegExp; readonly maxLength: number };
  readonly callId?: RegExp;
  readonly acceptsText: (text: string) => boolean;
  readonly keepsRefusals: boolean;
  readonly keepsInstructionTurns: boolean;
  readonly requiresToolsForHistory: boolean;
  readonly requiresToolsForParallelCalls: boolean;
  readonly rejectsTrailingWhitespace: boolean;
}

export interface RequestCodec {
  readonly limits: RequestLimits;
  decode(body: JsonObject, ctx: RequestDecodeContext): void;
  encode(request: NormalRequest, ctx: RequestEncodeContext): JsonObject;
}

export function isInstruction(message: Message): boolean {
  return message.role === "system" || message.role === "developer";
}
