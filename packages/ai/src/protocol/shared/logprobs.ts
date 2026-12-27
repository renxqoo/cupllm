import { isPlainObject, optionalObject } from "../../values/errors.ts";
import type { Adaptations } from "../ir/adaptations.ts";
import type { LogprobCandidate, TokenLogprob } from "../ir/output-details.ts";

export const maxTopLogprobs = 20;

function readCandidate(value: unknown, field: string): LogprobCandidate | undefined {
  const entry = isPlainObject(value) ? value : {};
  const { token, bytes } = entry;
  const logprob = entry[field];
  if (typeof token !== "string" || typeof logprob !== "number") return undefined;
  return Array.isArray(bytes) ? { token, logprob, bytes } : { token, logprob };
}

export function readTokenLogprobs(
  steps: readonly { readonly chosen: unknown; readonly top: unknown }[],
  adaptations: Adaptations,
  field = "logprob",
): TokenLogprob[] | undefined {
  const entries: TokenLogprob[] = [];
  for (const { chosen, top } of steps) {
    const entry = readCandidate(chosen, field);
    if (!entry) {
      adaptations.add("logprobs");
      return undefined;
    }
    const alternatives = Array.isArray(top) ? top : [];
    entries.push({
      ...entry,
      top: alternatives.flatMap((raw) => readCandidate(raw, field) ?? []),
    });
  }
  return entries.length ? entries : undefined;
}

export function readOpenAILogprobs(
  value: unknown,
  adaptations: Adaptations,
): TokenLogprob[] | undefined {
  const steps = Array.isArray(value) ? value : [];
  return readTokenLogprobs(
    steps.map((chosen) => ({ chosen, top: optionalObject(chosen).top_logprobs })),
    adaptations,
  );
}

function encodeCandidate({ token, logprob, bytes }: LogprobCandidate) {
  return { token, logprob, bytes: bytes ?? [...Buffer.from(token)] };
}

export function encodeOpenAILogprobs(entries: readonly TokenLogprob[]) {
  return entries.map((entry) => ({
    ...encodeCandidate(entry),
    top_logprobs: entry.top.map(encodeCandidate),
  }));
}
