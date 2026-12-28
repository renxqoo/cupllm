import { optionalObject } from "../../values/errors.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import { readChatReasoning } from "../wire/conversation-text.ts";
import { stringifyExact } from "../wire/json.ts";
import { observeReservedPlaintext } from "./token-rules.ts";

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

export function observePlaintext(stats: PlaintextStats, value: unknown): void {
  if (typeof value !== "string" || !value.length) return;
  observeReservedPlaintext(stats, value);
}

export function estimateTokensFromPlaintext(asciiChars: number, nonAsciiChars: number): number {
  return Math.max(1, Math.ceil(asciiChars / 4 + nonAsciiChars));
}

function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(optionalObject) : [];
}

function chatTexts(message: JsonObject, reasoningPath?: readonly string[]): unknown[] {
  const calls = [
    message.function_call,
    ...objects(message.tool_calls).map((call) => call.function),
  ];
  const custom = objects(message.tool_calls).map((call) => optionalObject(call.custom));
  return [
    readChatReasoning(message, reasoningPath) ?? message.reasoning_content ?? message.reasoning,
    message.refusal,
    message.content,
    ...objects(message.content).map((part) => part.text),
    optionalObject(message.audio).transcript,
    ...calls.map(optionalObject).flatMap((call) => [call.name, call.arguments]),
    ...custom.flatMap((call) => [call.name, call.input]),
  ];
}

function responsesTexts(item: JsonObject): unknown[] {
  if (item.type === "message" || item.type === "reasoning")
    return [...objects(item.summary), ...objects(item.content)].flatMap((part) => [
      part.text,
      part.refusal,
    ]);
  if (item.type === "function_call") return [item.name, item.arguments];
  return item.type === "custom_tool_call" ? [item.name, item.input] : [];
}

function messagesTexts(block: JsonObject): unknown[] {
  if (block.type === "tool_use" || block.type === "server_tool_use")
    return [block.name, stringifyExact(block.input ?? {})];
  return [block.type === "text" ? block.text : undefined, block.thinking];
}

function geminiTexts(part: JsonObject): unknown[] {
  const call = optionalObject(part.functionCall ?? part.function_call);
  return [
    part.text,
    optionalObject(part.executableCode ?? part.executable_code).code,
    ...(call.name ? [call.name, stringifyExact(call.args ?? {})] : []),
  ];
}

export function observeUnaryPlaintext(
  stats: PlaintextStats,
  protocol: Protocol,
  body: JsonObject,
  reasoningPath?: readonly string[],
): void {
  const texts = {
    chat: () =>
      objects(body.choices).flatMap((choice) =>
        chatTexts(optionalObject(choice.message), reasoningPath),
      ),
    responses: () => objects(body.output).flatMap(responsesTexts),
    messages: () => objects(body.content).flatMap(messagesTexts),
    gemini: () =>
      objects(body.candidates).flatMap((candidate) =>
        objects(optionalObject(candidate.content).parts).flatMap(geminiTexts),
      ),
  }[protocol]();
  for (const value of texts) observePlaintext(stats, value);
}

export function observeChatContent(stats: PlaintextStats, content: unknown): boolean {
  if (typeof content === "string") {
    if (!content.length) return false;
    observePlaintext(stats, content);
    return true;
  }
  if (!Array.isArray(content)) return false;
  const initialChunks = stats.chunks;
  for (let i = 0; i < content.length; i++) {
    const part = content[i];
    if (part !== null && typeof part === "object" && !Array.isArray(part)) {
      const rec = part as JsonObject;
      if (rec.type === "text") observePlaintext(stats, rec.text);
    }
  }
  return stats.chunks !== initialChunks;
}

export function observeToolPlaintext(stats: PlaintextStats, fn: JsonObject): void {
  observePlaintext(stats, fn.name);
  observePlaintext(stats, fn.arguments);
}

export function observeCompletionsPlaintext(stats: PlaintextStats, chunk: JsonObject): void {
  for (const choice of objects(chunk.choices)) observePlaintext(stats, choice.text);
}
