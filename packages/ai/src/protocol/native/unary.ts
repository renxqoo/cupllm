import { chatFinishes } from "../chat/finish.ts";
import { geminiFinishes } from "../gemini/finish.ts";
import { hasGeneratedResponseOutput } from "../review/response.ts";
import { blockedPrompt, reportsError } from "../wire/finish.ts";
import { isPlainObject, ModelError, optionalObject } from "../../values/errors.ts";
import { type Operation, type Protocol } from "../../values/vocabulary.ts";

const RESPONSES_FAILURE_STATUSES = new Set(["failed", "cancelled", "expired"]);
const RESPONSES_PENDING_STATUSES = new Set(["queued", "in_progress"]);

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

function normalizeTag(value: unknown, mode: "lower" | "upper"): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return mode === "lower" ? trimmed.toLowerCase() : trimmed.toUpperCase();
}

function hasFailureFinishReason(items: readonly unknown[], source: Operation): boolean {
  if (source !== "chat" && source !== "gemini") return false;
  const field = source === "chat" ? "finish_reason" : "finishReason";
  const failures = source === "chat" ? chatFinishes.failures : geminiFinishes.failures;
  const mode = source === "chat" ? "lower" : "upper";
  return items.some((raw) => {
    const normalized = normalizeTag(optionalObject(raw)[field], mode);
    return normalized.length > 0 && failures.has(normalized);
  });
}

export function isProviderFailureResponse(
  body: Record<string, unknown>,
  source: Operation,
): boolean {
  return (
    reportsError(body.error) ||
    normalizeTag(body.type, "lower") === "error" ||
    (source === "responses" &&
      RESPONSES_FAILURE_STATUSES.has(normalizeTag(body.status, "lower"))) ||
    ((source === "chat" || source === "gemini") &&
      hasFailureFinishReason(completionItems(body, source), source))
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

function answers(value: unknown, source: Protocol | "completions", sameProtocol: boolean): boolean {
  const item = optionalObject(value);
  if (source === "completions") return typeof item.text === "string";
  if (source === "chat") {
    const reason = normalizeTag(item.finish_reason, "lower");
    return (
      (sameProtocol && reason.length > 0 && !chatFinishes.failures.has(reason)) ||
      (isPlainObject(item.message) && Object.keys(item.message).length > 0)
    );
  }
  if (source === "gemini") {
    const reason = normalizeTag(item.finishReason, "upper");
    return (
      (reason.length > 0 && !geminiFinishes.failures.has(reason)) ||
      Array.isArray(optionalObject(item.content).parts)
    );
  }
  return Object.keys(item).length > 0;
}

export function assertSuccessfulResponse(
  body: Record<string, unknown>,
  source: Protocol | "completions",
  reasoningPath?: readonly string[],
  sameProtocol = false,
): readonly unknown[] {
  if (source === "gemini" && blockedPrompt(body)) {
    if (reportsError(body.error) || normalizeTag(body.type, "lower") === "error")
      throw new ModelError(502, "provider_failed", "Provider response failed");
    return [];
  }
  const items = completionItems(body, source);
  const answered =
    source === "completions"
      ? items.some((item) => Boolean(optionalObject(item).text))
      : hasGeneratedResponseOutput(body, source, reasoningPath);
  if (!answered && isProviderFailureResponse(body, source))
    throw new ModelError(502, "provider_failed", "Provider response failed");
  if (!answered && source === "responses" && body.status !== undefined) {
    const status = normalizeTag(body.status, "lower");
    if (
      status.length === 0 ||
      RESPONSES_PENDING_STATUSES.has(status) ||
      (!sameProtocol && status !== "completed" && status !== "incomplete")
    )
      throw new ModelError(502, "invalid_upstream", "Provider response is not completed");
  }
  const emptyAllowed = source === "messages" || source === "responses";
  if (
    !answered &&
    !(emptyAllowed && Array.isArray(source === "responses" ? body.output : body.content)) &&
    !items.some((item) => answers(item, source, sameProtocol))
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
