import { isPlainObject, optionalObject } from "../../values/errors.ts";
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

  constructor(private readonly count = Infinity) {}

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
    let slot = 0;
    while (this.taken.has(slot)) slot++;
    return slot < this.count ? slot : undefined;
  }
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
  if (entries.length === 1) {
    const raw = entries[0];
    if (isPlainObject(raw)) {
      const index = Number(raw.index ?? 0);
      const slot = slots.place(index === 0 ? "0" : String(index), index);
      if (slot !== undefined && (raw.index ?? slot) === slot) {
        return { body, parts: [{ index: slot, body }], changed: false };
      }
    }
  }
  const indexed = entries.some((entry) => typeof optionalObject(entry).index === "number");
  const seen = new Set<string>();
  const parts: CandidatePart[] = [];
  let changed = false;
  for (const [position, raw] of entries.entries()) {
    const entry = optionalObject(raw);
    const index = Number(entry.index ?? (indexed && !complete ? 0 : position));
    let key = String(index);
    if (complete) while (seen.has(key)) key += "+";
    seen.add(key);
    const slot = slots.place(key, index);
    if (slot === undefined || entry !== raw) {
      changed = true;
      continue;
    }
    const renumbered = (entry.index ?? slot) !== slot;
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
