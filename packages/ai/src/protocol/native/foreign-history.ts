import { isPlainObject, optionalObject } from "../../values/errors.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import { isConvertedCallId } from "../messages/search.ts";
import { isConvertedInterpreterCall } from "../responses/code-interpreter.ts";
import { openReasoningSeal } from "../shared/reasoning-seal.ts";
import { copyExact } from "../wire/json.ts";

type JsonObject = Record<string, unknown>;

export interface ForeignHistoryPolicy {
  readonly signedThinking: boolean;
}

function rewriteEntries(
  body: JsonObject,
  listField: string,
  partsField: string,
  keep: (part: JsonObject) => boolean,
): boolean {
  const entries = body[listField];
  if (!Array.isArray(entries)) return false;
  let changed = false;
  const next = entries.flatMap((entry) => {
    const parts = isPlainObject(entry) ? entry[partsField] : undefined;
    if (!Array.isArray(parts)) return [entry];
    const kept = parts.filter((part) => !isPlainObject(part) || keep(part));
    if (kept.length === parts.length) return [entry];
    changed = true;
    return kept.length ? [copyExact(entry, { ...entry, [partsField]: kept })] : [];
  });
  if (changed) body[listField] = copyExact(entries, next);
  return changed;
}

function continuesUnthoughtToolTurn(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  const content = optionalObject(messages.at(-1)).content;
  const answersTool =
    Array.isArray(content) && content.some((part) => optionalObject(part).type === "tool_result");
  const turn = optionalObject(
    messages.findLast((message) => optionalObject(message).role === "assistant"),
  ).content;
  const thought =
    Array.isArray(turn) &&
    turn.some((part) => /^(?:redacted_)?thinking$/.test(String(optionalObject(part).type)));
  return answersTool && !thought;
}

function cleanMessages(body: JsonObject, { signedThinking }: ForeignHistoryPolicy): string[] {
  const removed = new Set<string>();
  rewriteEntries(body, "messages", "content", (part) => {
    if (isConvertedCallId(part.type === "server_tool_use" ? part.id : part.tool_use_id)) {
      const search = part.name === "web_search" || part.type === "web_search_tool_result";
      removed.add(search ? "content.web_search" : "content.code_execution");
      return false;
    }
    if (part.type !== "thinking") return true;
    const { signature } = part;
    const foreign = openReasoningSeal(signature) ?? (signedThinking && !signature);
    if (foreign) removed.add("reasoning_history");
    return !foreign;
  });
  if (
    removed.has("reasoning_history") &&
    optionalObject(body.thinking).type === "enabled" &&
    continuesUnthoughtToolTurn(body.messages)
  ) {
    delete body.thinking;
    removed.add("thinking");
  }
  return [...removed];
}

function cleanResponses(body: JsonObject): string[] {
  if (!Array.isArray(body.input)) return [];
  const { input } = body;
  const removed = new Set<string>();
  const kept = input.filter((raw) => {
    const item = optionalObject(raw);
    const field = isConvertedInterpreterCall(item)
      ? "input.code_interpreter_call"
      : item.type === "reasoning" && openReasoningSeal(item.encrypted_content)
        ? "reasoning_history"
        : undefined;
    if (field) removed.add(field);
    return !field;
  });
  if (removed.size) body.input = copyExact(input, kept);
  return [...removed];
}

function cleanGemini(body: JsonObject): string[] {
  const changed = rewriteEntries(
    body,
    "contents",
    "parts",
    (part) => !openReasoningSeal(part.thoughtSignature ?? part.thought_signature),
  );
  return changed ? ["reasoning_history"] : [];
}

export function removeForeignHistory(
  body: JsonObject,
  protocol: Protocol,
  policy: ForeignHistoryPolicy,
): string[] {
  if (protocol === "messages") return cleanMessages(body, policy);
  if (protocol === "responses") return cleanResponses(body);
  return protocol === "gemini" ? cleanGemini(body) : [];
}
