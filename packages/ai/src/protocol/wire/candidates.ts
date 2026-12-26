import { ModelError, optionalObject } from "../../values/errors.ts";
import type { Operation } from "../../values/vocabulary.ts";
import { copyExact } from "./json.ts";

type JsonObject = Record<string, unknown>;

export type CandidatePart = { readonly index: number; readonly body: JsonObject };

function candidateField(operation: Operation): "candidates" | "choices" | undefined {
  if (operation === "gemini") return "candidates";
  return operation === "chat" || operation === "completions" ? "choices" : undefined;
}

export function assertSingleCandidate(body: JsonObject, operation: Operation): void {
  const field = candidateField(operation);
  const entries = field && body[field];
  if (!Array.isArray(entries) || !entries.length) return;
  if (entries.length !== 1 || (optionalObject(entries[0]).index ?? 0) !== 0)
    throw new ModelError(502, "invalid_upstream", "Candidate index exceeds requested count");
}

export function splitCandidates(
  body: JsonObject,
  operation: Operation,
  count?: number,
): CandidatePart[] {
  const field = candidateField(operation);
  const entries = field && body[field];
  if (!field || !Array.isArray(entries)) return [];
  const indexed = entries.some((entry) => typeof optionalObject(entry).index === "number");
  const seen = new Set<number>();
  return entries.map((entry, position) => {
    const index = optionalObject(entry).index ?? (indexed ? 0 : position);
    if (
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      (count !== undefined && index >= count)
    )
      throw new ModelError(502, "invalid_upstream", "Candidate index exceeds requested count");
    if (seen.has(index))
      throw new ModelError(502, "invalid_upstream", "Repeated candidate index in one frame");
    seen.add(index);
    return { index, body: copyExact(body, { ...body, [field]: [entry] }) };
  });
}

export function joinCandidates(
  body: JsonObject,
  operation: Operation,
  parts: readonly JsonObject[],
): JsonObject {
  const field = candidateField(operation);
  if (!field) return body;
  const entries = parts.flatMap((part) => {
    const values = part[field];
    return Array.isArray(values) ? values : [];
  });
  return copyExact(body, { ...body, [field]: entries });
}
