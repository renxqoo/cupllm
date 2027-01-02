import { optionalObject } from "../../values/errors.ts";
import type { LogprobCandidate, TokenLogprob } from "../ir/output-details.ts";
import type { Adaptations } from "../ir/adaptations.ts";
import { readTokenLogprobs } from "../shared/logprobs.ts";

function readGeminiLogprobs(raw: unknown, adaptations: Adaptations): TokenLogprob[] | undefined {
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

export function geminiPartLogprobs(
  raw: unknown,
  parts: readonly unknown[],
  adaptations: Adaptations,
): Map<number, TokenLogprob[]> | undefined {
  const entries = readGeminiLogprobs(raw, adaptations);
  if (!entries) return undefined;
  const scores = new Map<number, TokenLogprob[]>();
  let cursor = 0;
  for (const [index, rawPart] of parts.entries()) {
    const { text, thought } = optionalObject(rawPart);
    if (thought === true || typeof text !== "string" || !text) continue;
    const start = cursor;
    let offset = 0;
    while (cursor < entries.length && offset < text.length) {
      const { token } = entries[cursor]!;
      if (!text.startsWith(token, offset)) break;
      offset += token.length;
      cursor++;
    }
    if (offset !== text.length) {
      adaptations.add("logprobs");
      scores.set(index, entries.slice(start));
      return scores;
    }
    scores.set(index, entries.slice(start, cursor));
  }
  if (cursor < entries.length) {
    adaptations.add("logprobs");
    const last = [...scores.keys()].at(-1);
    if (last !== undefined) scores.set(last, scores.get(last)!.concat(entries.slice(cursor)));
  }
  return scores;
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
