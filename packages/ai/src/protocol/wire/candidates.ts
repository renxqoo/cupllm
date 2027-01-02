import { isPlainObject } from "../../values/errors.ts";
import type { Operation } from "../../values/vocabulary.ts";
import { copyExact } from "./json.ts";

type JsonObject = Record<string, unknown>;

export type CandidatePart = { readonly index: number; readonly body: JsonObject };

export type PlacedCandidates = {
  readonly body: JsonObject;
  readonly parts: readonly CandidatePart[];
  readonly changed: boolean;
};

function candidateField(operation: Operation): "candidates" | "choices" | undefined {
  if (operation === "gemini") return "candidates";
  return operation === "chat" || operation === "completions" ? "choices" : undefined;
}

export class CandidateSlots {
  private readonly placed = new Map<string, number>();
  private readonly taken = new Set<number>();
  private nextFree = 0;

  constructor(readonly count = Infinity) {}

  place(key: string, preferred: number): number | undefined {
    const known = this.placed.get(key);
    if (known !== undefined) return known;
    const slot = this.accepts(preferred) ? preferred : this.firstFree();
    if (slot === undefined) return undefined;
    this.placed.set(key, slot);
    this.taken.add(slot);
    return slot;
  }

  private accepts(index: number): boolean {
    return (
      Number.isSafeInteger(index) && index >= 0 && index < this.count && !this.taken.has(index)
    );
  }

  private firstFree(): number | undefined {
    while (this.taken.has(this.nextFree)) this.nextFree++;
    return this.nextFree < this.count ? this.nextFree : undefined;
  }
}

function reportedIndices(entries: readonly unknown[]): Set<number> | undefined {
  if (
    entries.length < 2 ||
    !entries.some(
      (entry) => isPlainObject(entry) && (entry.index === undefined || entry.index === null),
    )
  )
    return;
  const indices = new Set<number>();
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    if (typeof entry.index === "number" || typeof entry.index === "string")
      indices.add(Number(entry.index));
  }
  return indices;
}

export function placeCandidates(
  body: JsonObject,
  operation: Operation,
  slots: CandidateSlots,
  complete: boolean,
): PlacedCandidates {
  const field = candidateField(operation);
  const entries = field && body[field];
  if (!field || !Array.isArray(entries)) return { body, parts: [], changed: false };
  const explicit = reportedIndices(entries);
  const singleStream = !complete && slots.count === 1;
  const occurrences =
    entries.length > 1 && (complete || slots.count > 1) ? new Map<number, number>() : undefined;
  const parts: CandidatePart[] = [];
  let changed = false;
  let position = 0;
  for (const entry of entries) {
    if (!isPlainObject(entry)) {
      changed = true;
      continue;
    }
    const missing = entry.index === undefined || entry.index === null;
    if (missing && !singleStream) {
      while (explicit?.has(position)) position++;
    }
    if (missing && singleStream && !explicit?.size && position > 0) {
      changed = true;
      continue;
    }
    const raw = entry.index ?? position++;
    const index = typeof raw === "number" || typeof raw === "string" ? Number(raw) : NaN;
    const occurrence = occurrences?.get(index) ?? 0;
    occurrences?.set(index, occurrence + 1);
    const key = occurrence === 0 ? String(index) : `${index}:${occurrence}`;
    const slot = singleStream && missing ? 0 : slots.place(key, index);
    if (slot === undefined) {
      changed = true;
      continue;
    }
    const renumbered = missing
      ? !complete && (!singleStream || Boolean(explicit?.size))
      : entry.index !== slot;
    if (entries.length === 1 && !renumbered)
      return { body, parts: [{ index: slot, body }], changed: false };
    changed ||= renumbered;
    const candidate = renumbered ? copyExact(entry, { ...entry, index: slot }) : entry;
    parts.push({ index: slot, body: copyExact(body, { ...body, [field]: [candidate] }) });
  }
  return {
    body: changed
      ? joinCandidates(
          body,
          operation,
          parts.map((part) => part.body),
        )
      : body,
    parts,
    changed,
  };
}

export function splitCandidates(body: JsonObject, operation: Operation): readonly CandidatePart[] {
  return placeCandidates(body, operation, new CandidateSlots(), true).parts;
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
