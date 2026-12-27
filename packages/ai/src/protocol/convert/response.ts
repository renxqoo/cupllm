import { providerObject, text } from "../../values/errors.ts";
import type { Protocol, Usage, UsageDialect } from "../../values/vocabulary.ts";
import { assertReadableAnswer, type Adaptations } from "../ir/adaptations.ts";
import { settleFinish } from "../ir/finish.ts";
import type { ThinkingDisplay } from "../ir/request.ts";
import type { Completion, CompletionCandidate } from "../ir/response.ts";
import { assertSuccessfulResponse, completionItems } from "../native/unary.ts";
import type { ToolBindings } from "../ir/request.ts";
import { extractFinalUsage } from "../usage/usage.ts";
import { CandidateSlots, placeCandidates } from "../wire/candidates.ts";
import { responseCodecs } from "./codecs.ts";

export function decodeResponse(
  value: unknown,
  source: Protocol,
  kind: UsageDialect,
  usage: Usage | null | undefined = extractFinalUsage(value, kind),
  reasoningPath?: readonly string[],
  thinkingDisplay?: ThinkingDisplay,
  candidates = 1,
  adaptations: Adaptations = new Set(),
): Completion {
  const body = providerObject(value);
  const items = assertSuccessfulResponse(body, source, reasoningPath);
  const read = (values: readonly unknown[]): CompletionCandidate => {
    const { parts, finish = "stop" } = responseCodecs[source].decode(body, values, {
      reasoningPath,
      thinkingDisplay,
      adaptations,
    });
    const called = parts.some(({ type }) => type === "call");
    return { parts, finish: settleFinish(finish, called) };
  };
  const placed = placeCandidates(body, source, new CandidateSlots(candidates), true);
  if (placed.changed) adaptations.add("candidate_index");
  const [first, ...alternatives] = placed.parts.length
    ? placed.parts
        .toSorted((a, b) => a.index - b.index)
        .map(({ index, body: part }) => ({ ...read(completionItems(part, source)), index }))
    : [read(items)];
  if (![first!, ...alternatives].some(({ parts }) => parts.length))
    assertReadableAnswer(adaptations);
  return {
    id: text(body.id, `gen_${crypto.randomUUID()}`),
    ...first!,
    ...(alternatives.length ? { alternatives } : {}),
    usage: usage ?? undefined,
  };
}

export function encodeResponse(
  completion: Completion,
  target: Protocol,
  model: string,
  created = Math.floor(Date.now() / 1000),
  toolBindings?: ToolBindings,
  audioFormat?: string,
  adaptations: Adaptations = new Set(),
): Record<string, unknown> {
  return responseCodecs[target].encode(completion, {
    model,
    created,
    toolBindings,
    audioFormat,
    adaptations,
  });
}
