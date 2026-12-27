import { optionalObject } from "../../values/errors.ts";
import type { LogprobCandidate, TokenLogprob } from "../ir/output-details.ts";
import type { Adaptations } from "../ir/adaptations.ts";
import { readTokenLogprobs } from "../shared/logprobs.ts";

export function readGeminiLogprobs(
  raw: unknown,
  adaptations: Adaptations,
): TokenLogprob[] | undefined {
  const { chosenCandidates, topCandidates } = optionalObject(raw);
  if (!Array.isArray(chosenCandidates)) return undefined;
  const steps = Array.isArray(topCandidates) ? topCandidates : [];
  return readTokenLogprobs(
    chosenCandidates.map((chosen, index) => ({
      chosen,
      top: optionalObject(steps[index]).candidates,
    })),
    adaptations,
    "logProbability",
  );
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
