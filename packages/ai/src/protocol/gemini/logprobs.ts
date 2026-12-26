import { isPlainObject } from "../../values/errors.ts";
import type { LogprobCandidate, TokenLogprob } from "../ir/output-details.ts";
import { readLogprobCandidate } from "../shared/logprobs.ts";

const field = "logProbability";

export function readGeminiLogprobs(raw: unknown): TokenLogprob[] | undefined {
  if (!isPlainObject(raw) || !Array.isArray(raw.chosenCandidates) || !raw.chosenCandidates.length)
    return undefined;
  const steps = Array.isArray(raw.topCandidates) ? raw.topCandidates : [];
  return raw.chosenCandidates.map((chosen, index) => {
    const step: unknown = steps[index];
    const top = isPlainObject(step) && Array.isArray(step.candidates) ? step.candidates : [];
    return {
      ...readLogprobCandidate(chosen, field),
      top: top.map((entry) => readLogprobCandidate(entry, field)),
    };
  });
}

function encodeCandidate({ token, logprob }: LogprobCandidate) {
  return { token, logProbability: logprob };
}

export function geminiLogprobs(entries: readonly TokenLogprob[]) {
  if (!entries.length) return {};
  const sum = entries.reduce((total, { logprob }) => total + logprob, 0);
  return {
    avgLogprobs: sum / entries.length,
    logprobsResult: {
      chosenCandidates: entries.map(encodeCandidate),
      topCandidates: entries.map(({ top }) => ({ candidates: top.map(encodeCandidate) })),
    },
  };
}
