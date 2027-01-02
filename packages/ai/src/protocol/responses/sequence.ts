import { numberLiteral } from "../wire/json.ts";

const maxSequence = Number.MAX_SAFE_INTEGER - 1_000_000_000;

export function responseSequence(body: Record<string, unknown>, next: number): number {
  const value = body.sequence_number;
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= next &&
    value < maxSequence &&
    numberLiteral(body, "sequence_number") === undefined
    ? value
    : next;
}
