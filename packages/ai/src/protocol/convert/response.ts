import { providerObject, text } from "../../values/errors.ts";
import type { Protocol, Usage, UsageDialect } from "../../values/vocabulary.ts";
import { settleFinish } from "../ir/finish.ts";
import type { ThinkingDisplay } from "../ir/request.ts";
import type { Completion, CompletionCandidate } from "../ir/response.ts";
import { assertSuccessfulResponse } from "../native/unary.ts";
import type { ToolBindings } from "../ir/request.ts";
import { extractFinalUsage } from "../usage/usage.ts";
import { assertSingleCandidate, splitCandidates } from "../wire/candidates.ts";
import { responseCodecs } from "./codecs.ts";

export function decodeResponse(
  value: unknown,
  source: Protocol,
  kind: UsageDialect,
  usage: Usage | null | undefined = extractFinalUsage(value, kind),
  reasoningPath?: readonly string[],
  thinkingDisplay?: ThinkingDisplay,
  candidates = 1,
): Completion {
  const body = providerObject(value);
  const items = assertSuccessfulResponse(body, source);
  const read = (values: readonly unknown[]): CompletionCandidate => {
    const { parts, finish = "stop" } = responseCodecs[source].decode(body, values, {
      reasoningPath,
      thinkingDisplay,
    });
    const called = parts.some(({ type }) => type === "call");
    return { parts, finish: settleFinish(finish, called) };
  };
  const separate = candidates > 1 ? splitCandidates(body, source, candidates) : [];
  const [first, ...alternatives] = separate.length
    ? separate
        .sort((a, b) => a.index - b.index)
        .map(({ index, body: part }) => ({
          ...read(assertSuccessfulResponse(part, source)),
          index,
        }))
    : [read(items)];
  if (candidates === 1) assertSingleCandidate(body, source);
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
): Record<string, unknown> {
  return responseCodecs[target].encode(completion, {
    model,
    created,
    toolBindings,
    audioFormat,
  });
}
