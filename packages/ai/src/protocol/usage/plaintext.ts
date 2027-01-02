import { optionalObject } from "../../values/errors.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import { readChatReasoning } from "../wire/conversation-text.ts";
import { stringifyExact } from "../wire/json.ts";
import { reservedTextTokens, type TextContinuation } from "./token-rules.ts";

type JsonObject = Record<string, unknown>;

export function isPlainChatMessage(message: JsonObject) {
  for (const key in message) {
    if (!Object.hasOwn(message, key)) continue;
    const value = message[key];
    if (!(
      (key === "role" && value === "assistant") ||
      (key === "content" && (value === null || typeof value === "string")) ||
      (key === "refusal" && value === null)
    )) {
      return false;
    }
  }
  return true;
}

export type PlaintextStats = {
  asciiChars: number;
  nonAsciiChars: number;
  chunks: number;
  reservedTokens: number;
};

export function emptyPlaintextStats(): PlaintextStats {
  return { asciiChars: 0, nonAsciiChars: 0, chunks: 0, reservedTokens: 0 };
}

export function observePlaintext(
  stats: PlaintextStats,
  value: unknown,
  continuation?: TextContinuation,
): void {
  if (typeof value !== "string" || !value.length) return;
  stats.chunks++;
  stats.reservedTokens += reservedTextTokens(value, stats, continuation);
}

export function createTextField(): TextContinuation {
  return { letters: 0, highSurrogate: false };
}

export function createTextFields(limit = 4_096) {
  const fields = new Map<number | string, TextContinuation>();
  return {
    get(key: number | string) {
      let field = fields.get(key);
      if (!field) {
        field = createTextField();
        if (fields.size < limit) fields.set(key, field);
      }
      return field;
    },
    close(key: number | string) {
      fields.delete(key);
    },
  };
}

export function estimateTokensFromPlaintext(asciiChars: number, nonAsciiChars: number): number {
  return Math.max(1, Math.ceil(asciiChars / 4 + nonAsciiChars));
}

function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(optionalObject) : [];
}

function adjacentText(stats: PlaintextStats) {
  let previous: unknown;
  let field: TextContinuation | undefined;
  return (kind: unknown, value: unknown) => {
    if (typeof value !== "string") {
      field = undefined;
      return;
    }
    if (!field || previous !== kind) field = createTextField();
    previous = kind;
    observePlaintext(stats, value, field);
  };
}

function observeChatMessage(
  stats: PlaintextStats,
  message: JsonObject,
  reasoningPath?: readonly string[],
) {
  observePlaintext(
    stats,
    readChatReasoning(message, reasoningPath) ?? message.reasoning_content ?? message.reasoning,
  );
  observePlaintext(stats, message.refusal);
  if (Array.isArray(message.content)) {
    const text = adjacentText(stats);
    for (const part of objects(message.content)) text(part.type, part.text);
  } else observePlaintext(stats, message.content);
  observePlaintext(stats, optionalObject(message.audio).transcript);
  const legacy = optionalObject(message.function_call);
  observePlaintext(stats, legacy.name);
  observePlaintext(stats, legacy.arguments);
  for (const call of objects(message.tool_calls)) {
    const fn = optionalObject(call.function);
    const custom = optionalObject(call.custom);
    observePlaintext(stats, fn.name);
    observePlaintext(stats, fn.arguments);
    observePlaintext(stats, custom.name);
    observePlaintext(stats, custom.input);
  }
}

function observeResponsesItem(stats: PlaintextStats, item: JsonObject) {
  if (item.type === "message" || item.type === "reasoning") {
    for (const parts of [item.summary, item.content]) {
      const text = adjacentText(stats);
      const refusal = adjacentText(stats);
      for (const part of objects(parts)) {
        text(part.type, part.text);
        refusal(part.type, part.refusal);
      }
    }
  } else if (item.type === "function_call" || item.type === "custom_tool_call") {
    observePlaintext(stats, item.name);
    observePlaintext(stats, item.type === "function_call" ? item.arguments : item.input);
  }
}

function observeMessagesContent(stats: PlaintextStats, content: unknown) {
  const text = adjacentText(stats);
  const thinking = adjacentText(stats);
  for (const block of objects(content)) {
    const tool = block.type === "tool_use" || block.type === "server_tool_use";
    text(block.type, block.type === "text" ? block.text : undefined);
    thinking(block.type, tool ? undefined : block.thinking);
    if (tool) {
      observePlaintext(stats, block.name);
      observePlaintext(stats, stringifyExact(block.input ?? {}));
    }
  }
}

function observeGeminiParts(stats: PlaintextStats, parts: unknown) {
  const text = adjacentText(stats);
  for (const part of objects(parts)) {
    text(part.thought === true, part.text);
    observePlaintext(stats, optionalObject(part.executableCode ?? part.executable_code).code);
    const call = optionalObject(part.functionCall ?? part.function_call);
    if (call.name) {
      observePlaintext(stats, call.name);
      observePlaintext(stats, stringifyExact(call.args ?? {}));
    }
  }
}

export function observeUnaryPlaintext(
  stats: PlaintextStats,
  protocol: Protocol,
  body: JsonObject,
  reasoningPath?: readonly string[],
): void {
  if (protocol === "chat") {
    for (const choice of objects(body.choices))
      observeChatMessage(stats, optionalObject(choice.message), reasoningPath);
  } else if (protocol === "responses") {
    for (const item of objects(body.output)) observeResponsesItem(stats, item);
  } else if (protocol === "messages") {
    observeMessagesContent(stats, body.content);
  } else {
    for (const candidate of objects(body.candidates))
      observeGeminiParts(stats, optionalObject(candidate.content).parts);
  }
}

export function observeChatContent(
  stats: PlaintextStats,
  content: unknown,
  field: TextContinuation,
): boolean {
  if (typeof content === "string") {
    if (!content.length) return false;
    observePlaintext(stats, content, field);
    return true;
  }
  if (!Array.isArray(content)) return false;
  const initialChunks = stats.chunks;
  for (let i = 0; i < content.length; i++) {
    const part = content[i];
    if (part !== null && typeof part === "object" && !Array.isArray(part)) {
      const rec = part as JsonObject;
      if (rec.type === "text") observePlaintext(stats, rec.text, field);
    }
  }
  return stats.chunks !== initialChunks;
}

export function createToolFields() {
  return { name: createTextField(), args: createTextField() };
}

export function observeToolPlaintext(
  stats: PlaintextStats,
  fields: ReturnType<typeof createToolFields>,
  name: unknown,
  args: unknown,
): void {
  observePlaintext(stats, name, fields.name);
  observePlaintext(stats, args, fields.args);
}

export function observeCompletionsPlaintext(
  stats: PlaintextStats,
  chunk: JsonObject,
  fields: ReturnType<typeof createTextFields>,
): void {
  for (const [position, choice] of objects(chunk.choices).entries()) {
    const index =
      typeof choice.index === "number" && Number.isSafeInteger(choice.index)
        ? choice.index
        : position;
    observePlaintext(stats, choice.text, fields.get(index));
  }
}
