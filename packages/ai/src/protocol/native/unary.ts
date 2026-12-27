import { hasGeneratedResponseOutput } from "../review/response.ts";
import { blockedPrompt, reportsError } from "../wire/finish.ts";
import { isPlainObject, ModelError, optionalObject } from "../../values/errors.ts";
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
  return (
    reportsError(body.error) ||
    body.type === "error" ||
    (source === "responses" && (body.status === "failed" || body.status === "cancelled"))
  );
}

export function completionItems(
  body: Record<string, unknown>,
  source: Protocol | "completions",
): readonly unknown[] {
  if (source === "responses") return Array.isArray(body.output) ? body.output : [];
  if (source === "messages") return Array.isArray(body.content) ? body.content : [];
  const items = source === "gemini" ? body.candidates : body.choices;
  return Array.isArray(items) ? items : [];
}

function answers(value: unknown, source: Protocol | "completions"): boolean {
  const item = optionalObject(value);
  if (source === "completions") return typeof item.text === "string";
  if (source === "chat") return isPlainObject(item.message) && Object.keys(item.message).length > 0;
  if (source === "gemini")
    return Boolean(item.finishReason) || Array.isArray(optionalObject(item.content).parts);
  return Object.keys(item).length > 0;
}

export function assertSuccessfulResponse(
  body: Record<string, unknown>,
  source: Protocol | "completions",
  reasoningPath?: readonly string[],
): readonly unknown[] {
  if (source === "gemini" && blockedPrompt(body)) return [];
  const items = completionItems(body, source);
  const answered =
    source === "completions"
      ? items.some((item) => Boolean(optionalObject(item).text))
      : hasGeneratedResponseOutput(body, source, reasoningPath);
  if (!answered && isProviderFailureResponse(body, source))
    throw new ModelError(502, "provider_failed", "Provider response failed");
  if (
    !answered &&
    source === "responses" &&
    body.status !== undefined &&
    body.status !== "completed" &&
    body.status !== "incomplete"
  )
    throw new ModelError(502, "invalid_upstream", "Provider response is not completed");
  const emptyAllowed = source === "messages" || source === "responses";
  if (
    !answered &&
    !(emptyAllowed && Array.isArray(source === "responses" ? body.output : body.content)) &&
    !items.some((item) => answers(item, source))
  )
    throw new ModelError(502, "invalid_upstream", `Missing ${source} completion data`);
  return items;
}

export function dropEmptyError(body: Record<string, unknown>, operation: Operation): boolean {
  if (body.error === undefined || body.error === null || reportsError(body.error)) return false;
  if (operation === "responses") body.error = null;
  else delete body.error;
  return true;
}
