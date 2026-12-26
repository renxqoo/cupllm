import { isPlainObject, ModelError } from "../../values/errors.ts";
import type { LogprobCandidate, TokenLogprob } from "../ir/output-details.ts";

export const maxTopLogprobs = 20;

export function readLogprobCandidate(value: unknown, field = "logprob"): LogprobCandidate {
  const entry = isPlainObject(value) ? value : {};
  const { token, bytes } = entry;
  const logprob = entry[field];
  if (typeof token !== "string" || typeof logprob !== "number")
    throw new ModelError(502, "invalid_upstream", "Invalid upstream token log probability");
  return Array.isArray(bytes) ? { token, logprob, bytes } : { token, logprob };
}

export function readOpenAILogprobs(value: unknown): TokenLogprob[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  return value.map((raw) => {
    const top = isPlainObject(raw) && Array.isArray(raw.top_logprobs) ? raw.top_logprobs : [];
    return {
      ...readLogprobCandidate(raw),
      top: top.map((entry) => readLogprobCandidate(entry)),
    };
  });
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
