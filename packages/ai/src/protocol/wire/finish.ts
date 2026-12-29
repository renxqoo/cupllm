import { optionalObject } from "../../values/errors.ts";
import type { Protocol, UsageDialect } from "../../values/vocabulary.ts";
function promptBlockReason(body: Record<string, unknown>): string | undefined {
  const feedback = optionalObject(body.promptFeedback ?? body.prompt_feedback);
  const raw = feedback.blockReason ?? feedback.block_reason;
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toUpperCase();
  return normalized.length > 0 && normalized !== "BLOCK_REASON_UNSPECIFIED"
    ? normalized
    : undefined;
}

export function blockedPrompt(body: Record<string, unknown>): boolean {
  return promptBlockReason(body) !== undefined;
}

function hasCompletionValue(value: unknown): boolean {
  return (
    value !== null && value !== undefined && (typeof value !== "string" || value.trim().length > 0)
  );
}

export function reportsError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return Boolean(error);
  return Object.values(error).some(reportsError);
}

export function hasChoiceFinishReason(body: Record<string, unknown>): boolean {
  return (
    Array.isArray(body.choices) &&
    body.choices.some((raw) => hasCompletionValue(optionalObject(raw).finish_reason))
  );
}

export function hasConversationCompletion(
  protocol: Protocol,
  body: Record<string, unknown>,
  type: unknown = body.type,
): boolean {
  if (protocol === "responses") return isResponsesTerminalEvent(type);
  if (protocol === "messages" && type === "message_stop") return true;
  return streamFinishMarker(protocol, body, type) !== undefined;
}

export function streamFinishMarker(
  protocol: Protocol,
  body: Record<string, unknown>,
  type: unknown,
): string | undefined {
  if (protocol === "responses") return undefined;
  if (protocol === "messages") {
    const reason = optionalObject(body.delta).stop_reason;
    return type === "message_delta" && typeof reason === "string" && reason.trim().length > 0
      ? reason.trim()
      : undefined;
  }
  if (protocol === "gemini") {
    const blockReason = promptBlockReason(body);
    if (blockReason) return blockReason;
  }
  const entries = protocol === "chat" ? body.choices : body.candidates;
  if (!Array.isArray(entries)) return undefined;
  const field = protocol === "chat" ? "finish_reason" : "finishReason";
  for (const raw of entries) {
    const reason = optionalObject(raw)[field];
    if (typeof reason === "string" && reason.trim().length > 0) return reason.trim();
  }
}

export function isResponsesTerminalEvent(type: unknown): boolean {
  return type === "response.completed" || type === "response.incomplete";
}

export function isNamedStreamFailure(type: unknown): boolean {
  return type === "error" || type === "response.failed";
}

export function isConversationTrailer(
  protocol: Protocol,
  body: Record<string, unknown>,
  dialect?: UsageDialect,
  type: unknown = body.type,
  allowEmptyChatDelta = false,
): boolean {
  if (protocol === "chat") {
    return (
      !reportsError(body.error) &&
      (!Array.isArray(body.choices) ||
        body.choices.every((entry) => {
          if (!allowEmptyChatDelta) return false;
          const choice = optionalObject(entry);
          return (
            !hasCompletionValue(choice.finish_reason) &&
            Object.entries(optionalObject(choice.delta)).every(
              ([key, value]) => key === "content" && value === "",
            )
          );
        }))
    );
  }
  if (protocol === "messages")
    return (
      type === "message_stop" ||
      type === "ping" ||
      (type === "message_delta" && !hasCompletionValue(optionalObject(body.delta).stop_reason))
    );
  return (
    protocol === "gemini" &&
    !reportsError(body.error) &&
    Boolean(dialect === "openai" || dialect === "anthropic" ? body.usage : body.usageMetadata) &&
    (!Array.isArray(body.candidates) ||
      !body.candidates.some((entry) => optionalObject(entry).content))
  );
}
