import { visitCacheMarkOwners, CACHE_MARK_FIELDS, requestedCacheWrites } from "./controls.ts";
import { exactJsonReplacer } from "../wire/json.ts";
import { optionalObject } from "../../values/errors.ts";
import type { Operation } from "../../values/vocabulary.ts";

type ConversationTurns = { readonly instructions: unknown; readonly turns: readonly unknown[] };

function conversationTurns(
  operation: Operation,
  body: Record<string, unknown>,
): ConversationTurns | undefined {
  const list = (value: unknown): readonly unknown[] =>
    Array.isArray(value) ? value : value === undefined ? [] : [value];
  if (operation === "chat" || operation === "messages")
    return { instructions: body.system, turns: list(body.messages) };
  if (operation === "responses")
    return { instructions: body.instructions, turns: list(body.input) };
  if (operation === "gemini")
    return {
      instructions: body.systemInstruction ?? body.system_instruction,
      turns: list(body.contents),
    };
  return undefined;
}

const MODEL_ITEMS: ReadonlySet<string> = new Set([
  "function_call",
  "custom_tool_call",
  "reasoning",
]);

function isModelTurn(turn: unknown): boolean {
  const { role, type } = optionalObject(turn);
  return role === "assistant" || role === "model" || MODEL_ITEMS.has(String(type));
}

function isUserTurn(turn: unknown): boolean {
  if (typeof turn === "string") return true;
  const { role } = optionalObject(turn);
  return role === "user" || (role === undefined && !isModelTurn(turn));
}

export function conversationSeed(
  operation: Operation,
  body: Record<string, unknown>,
): string | undefined {
  const conversation = conversationTurns(operation, body);
  if (!conversation) return undefined;
  const { instructions, turns } = conversation;
  const firstUserTurn = turns.findIndex(isUserTurn);
  if (firstUserTurn === -1) return undefined;
  if (!turns.some(isModelTurn) && requestedCacheWrites(body) === "none") return undefined;
  return historyWriter(body)([instructions, turns.slice(0, firstUserTurn + 1)]);
}

const UNMEASURED_FIELDS = new Set([
  "model",
  "messages",
  "input",
  "contents",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "temperature",
  "top_p",
  "top_k",
  "stop",
  "stop_sequences",
  "seed",
  "user",
  "metadata",
  "store",
  "service_tier",
]);
const REWRITES_CONTEXT = ["truncation", "context_management", "previous_response_id"] as const;

export type ConversationHistory = {
  readonly context: string;
  readonly turns: readonly {
    readonly value: unknown;
    readonly text: string;
    readonly fromModel: boolean;
  }[];
};

const EMPTY_CONTEXT_BY_OP: Partial<Record<Operation, string>> = {
  chat: '["chat",[]]',
  messages: '["messages",[]]',
  responses: '["responses",[]]',
  gemini: '["gemini",[]]',
};

function historyWriter(body: Record<string, unknown>) {
  const markedOwners: Record<string, unknown>[] = [];
  visitCacheMarkOwners(body, (owner) => {
    if ("cache_control" in owner || "prompt_cache_breakpoint" in owner) {
      markedOwners.push(owner);
    }
    return false;
  });
  const exact = exactJsonReplacer(body);
  if (markedOwners.length === 0 && !exact) {
    return (value: unknown) => JSON.stringify(value) ?? "null";
  }
  if (markedOwners.length === 0) {
    return (value: unknown) => JSON.stringify(value, exact) ?? "null";
  }
  const markedSet = new Set(markedOwners);
  function omitMark(this: Record<string, unknown>, key: string, child: unknown) {
    if (markedSet.has(this) && (key === "cache_control" || key === "prompt_cache_breakpoint"))
      return undefined;
    return exact ? exact.call(this, key, child) : child;
  }
  return (value: unknown) => JSON.stringify(value, omitMark) ?? "null";
}

export function conversationHistory(
  operation: Operation,
  body: Record<string, unknown>,
): ConversationHistory | undefined {
  const conversation = conversationTurns(operation, body);
  if (!conversation || conversation.turns.length === 0) return undefined;
  for (let i = 0; i < REWRITES_CONTEXT.length; i++) {
    const val = body[REWRITES_CONTEXT[i]!];
    if (val !== undefined && val !== null && val !== "disabled") return undefined;
  }
  const stableText = historyWriter(body);
  let contextEntries: [string, unknown][] | null = null;
  for (const field in body) {
    if (!Object.hasOwn(body, field)) continue;
    if (
      UNMEASURED_FIELDS.has(field) ||
      field === CACHE_MARK_FIELDS[0] ||
      field === CACHE_MARK_FIELDS[1]
    )
      continue;
    contextEntries ??= [];
    contextEntries.push([field, body[field]]);
  }
  let contextText: string;
  if (!contextEntries) {
    contextText = EMPTY_CONTEXT_BY_OP[operation] ?? stableText([operation, []]);
  } else {
    const exact = exactJsonReplacer(body);
    if (exact) {
      for (let i = 0; i < contextEntries.length; i++) {
        const entry = contextEntries[i]!;
        entry[1] = exact.call(body, entry[0], entry[1]);
      }
    }
    contextText = stableText([operation, contextEntries]);
  }
  const rawTurns = conversation.turns;
  const turns: {
    readonly value: unknown;
    readonly text: string;
    readonly fromModel: boolean;
  }[] = [];
  for (let i = 0; i < rawTurns.length; i++) {
    const value = rawTurns[i];
    turns.push({
      value,
      text: stableText(value),
      fromModel: isModelTurn(value),
    });
  }
  return {
    context: contextText,
    turns,
  };
}
