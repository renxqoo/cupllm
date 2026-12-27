import { cacheMarkOwners, CACHE_MARK_FIELDS, requestedCacheWrites } from "./controls.ts";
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

function historyWriter(body: Record<string, unknown>) {
  const marked = new Set(
    Array.from(cacheMarkOwners(body)).filter((owner) =>
      CACHE_MARK_FIELDS.some((field) => field in owner),
    ),
  );
  function omitMark(this: Record<string, unknown>, key: string, child: unknown) {
    return marked.has(this) && CACHE_MARK_FIELDS.some((field) => field === key) ? undefined : child;
  }
  return (value: unknown) => JSON.stringify(value, marked.size ? omitMark : undefined) ?? "null";
}

export function conversationHistory(
  operation: Operation,
  body: Record<string, unknown>,
): ConversationHistory | undefined {
  const conversation = conversationTurns(operation, body);
  if (!conversation || conversation.turns.length === 0) return undefined;
  if (
    REWRITES_CONTEXT.some(
      (field) => body[field] !== undefined && body[field] !== null && body[field] !== "disabled",
    )
  )
    return undefined;
  const stableText = historyWriter(body);
  const context = Object.entries(body).filter(
    ([field]) => !UNMEASURED_FIELDS.has(field) && !CACHE_MARK_FIELDS.some((mark) => mark === field),
  );
  return {
    context: stableText([operation, context]),
    turns: conversation.turns.map((value) => ({
      value,
      text: stableText(value),
      fromModel: isModelTurn(value),
    })),
  };
}
