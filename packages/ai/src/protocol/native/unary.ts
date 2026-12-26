import { blockedPrompt } from "../wire/finish.ts";
import { ModelError, optionalObject, providerObject as object } from "../../values/errors.ts";
import { type Operation, type Protocol } from "../../values/vocabulary.ts";

export function normalizeSameProtocolUnaryResponse(
  operation: Operation,
  body: Record<string, unknown>,
  created = Math.floor(Date.now() / 1000),
): boolean {
  let modified = false;
  if (operation === "chat") {
    if (typeof body.object !== "string" || body.object.length === 0) {
      body.object = "chat.completion";
      modified = true;
    }
    if (typeof body.created !== "number" || !Number.isFinite(body.created)) {
      body.created = created;
      modified = true;
    }
  } else if (operation === "responses") {
    if (!Object.hasOwn(body, "error")) {
      body.error = null;
      modified = true;
    }
    if (!Object.hasOwn(body, "metadata")) {
      body.metadata = {};
      modified = true;
    }
  }
  return modified;
}

export function isProviderFailureResponse(
  body: Record<string, unknown>,
  source: Operation,
): boolean {
  return Boolean(
    body.error ||
    body.type === "error" ||
    (source === "responses" && (body.status === "failed" || body.status === "cancelled")),
  );
}

export function assertSuccessfulResponse(
  body: Record<string, unknown>,
  source: Protocol | "completions",
): unknown[] {
  if (isProviderFailureResponse(body, source))
    throw new ModelError(502, "provider_failed", "Provider response failed");
  if (
    source === "responses" &&
    body.status !== undefined &&
    body.status !== "completed" &&
    body.status !== "incomplete"
  )
    throw new ModelError(502, "invalid_upstream", "Provider response is not completed");

  if (source === "gemini" && blockedPrompt(body)) return [];
  const parts =
    source === "responses"
      ? body.output
      : source === "messages"
        ? body.content
        : source === "gemini"
          ? body.candidates
          : body.choices;
  if (
    !Array.isArray(parts) ||
    ((source === "chat" || source === "completions" || source === "gemini") && !parts.length)
  )
    throw new ModelError(502, "invalid_upstream", `Missing ${source} completion data`);
  for (const value of parts) {
    const part = object(value);
    if (source === "chat") {
      const message = object(part.message);
      if (
        !Object.hasOwn(message, "content") &&
        !Object.hasOwn(message, "refusal") &&
        !Object.hasOwn(message, "tool_calls") &&
        !Object.hasOwn(message, "function_call") &&
        !Object.hasOwn(message, "audio") &&
        message.role !== "assistant"
      )
        throw new ModelError(502, "invalid_upstream", "Missing chat message data");
    }
    if (source === "completions" && typeof part.text !== "string")
      throw new ModelError(502, "invalid_upstream", "Missing completion text");
    if (
      source === "gemini" &&
      !(typeof part.finishReason === "string" && part.finishReason) &&
      !Array.isArray(optionalObject(part.content).parts)
    )
      throw new ModelError(502, "invalid_upstream", "Missing Gemini candidate content");
    if (
      (source === "messages" || source === "responses") &&
      !(typeof part.type === "string" && part.type)
    )
      throw new ModelError(502, "invalid_upstream", `Missing ${source} output item type`);
  }
  return parts;
}
