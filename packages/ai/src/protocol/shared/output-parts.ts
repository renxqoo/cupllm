import type { Adaptations } from "../ir/adaptations.ts";
import { isIncomplete, settleFinish } from "../ir/finish.ts";
import {
  newCallId,
  type CompletionCandidate,
  type OutputPart,
  type TextOutputPart,
} from "../ir/response.ts";
import { parseProviderJson } from "../wire/json.ts";
import type { TokenLogprob } from "../ir/output-details.ts";
import type { ThinkingDisplay } from "../ir/request.ts";
import { readResponseText } from "../wire/conversation-text.ts";
import { isPlainObject, ModelError, text } from "../../values/errors.ts";
import { characterCount, offsetCitation, readUrlCitation, type UrlCitation } from "./citations.ts";
import { jsonArguments } from "./tools.ts";

export function readUpstreamRefusal(value: unknown, adaptations: Adaptations): string {
  if (typeof value === "string") return value;
  if (value !== null && value !== undefined) adaptations.add("refusal");
  return "";
}

export class OutputParts {
  readonly parts: OutputPart[] = [];

  constructor(
    private readonly adaptations: Adaptations,
    private readonly thinkingDisplay?: ThinkingDisplay,
  ) {}

  text(
    value: unknown,
    annotations?: TextOutputPart["annotations"],
    logprobs?: TokenLogprob[],
  ): void {
    const content = readResponseText(value, this.adaptations);
    if (content || annotations?.length)
      this.parts.push({
        type: "text",
        text: content,
        ...(annotations?.length ? { annotations } : {}),
        ...(logprobs ? { logprobs } : {}),
      });
  }

  refusal(value: unknown): void {
    const refusal = readUpstreamRefusal(value, this.adaptations);
    if (refusal) this.parts.push({ type: "refusal", text: refusal });
  }

  reasoning(value: unknown, signature?: unknown): void {
    const visible = this.thinkingDisplay !== "omitted" && typeof value === "string" ? value : "";
    if (typeof signature === "string" && signature)
      this.parts.push({ type: "reasoning", text: visible, signature });
    else if (visible) this.parts.push({ type: "reasoning", text: visible });
  }

  call(id: unknown, name: unknown, args: unknown): void {
    this.parts.push({
      type: "call",
      id: text(id) || newCallId(),
      name: text(name),
      arguments: jsonArguments(args),
    });
  }
}

export function joinedText(parts: readonly OutputPart[], type: "text" | "reasoning" | "refusal") {
  let joined = "";
  for (const part of parts) if (part.type === type) joined += part.text;
  return joined;
}

export function collectCitations(parts: readonly OutputPart[]): UrlCitation[] {
  const annotations: UrlCitation[] = [];
  if (!parts.some((part) => part.type === "text" && part.annotations?.length)) return annotations;
  let offset = 0;
  for (const part of parts) {
    if (part.type !== "text") continue;
    const length = characterCount(part.text);
    for (const raw of part.annotations ?? []) {
      const citation = readUrlCitation(raw);
      if (citation) annotations.push(offsetCitation(citation, offset, length));
    }
    offset += length;
  }
  return annotations;
}

export function collectLogprobs(parts: readonly OutputPart[]): TokenLogprob[] {
  return parts.flatMap((part) => (part.type === "text" ? (part.logprobs ?? []) : []));
}

export function parseCallArguments(args: string): Record<string, unknown> | undefined {
  try {
    const value = parseProviderJson(args.trim() ? args : "{}");
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function hasParsableArguments(args: string): boolean {
  return parseCallArguments(args) !== undefined;
}

export function omitMedia(
  kind: "audio" | "image",
  answered: boolean,
  adaptations: Adaptations,
): void {
  if (!answered)
    throw new ModelError(502, "conversion_loss", `The client protocol cannot carry the ${kind}`);
  adaptations.add(kind);
}

export function withoutRefusals<T extends CompletionCandidate>(completion: T): T {
  if (!completion.parts.some(({ type }) => type === "refusal")) return completion;
  return {
    ...completion,
    finish: "content_filter",
    parts: completion.parts.map((part) =>
      part.type === "refusal" ? { type: "text", text: part.text } : part,
    ),
  };
}

export function withoutBrokenCalls<T extends CompletionCandidate>(
  completion: T,
  adaptations: Adaptations,
): T {
  const parts = completion.parts.filter(
    (part) => part.type !== "call" || hasParsableArguments(part.arguments),
  );
  if (parts.length === completion.parts.length) return completion;
  if (!isIncomplete(completion.finish)) {
    if (!parts.length)
      throw new ModelError(502, "conversion_loss", "Upstream tool arguments are not a JSON object");
    adaptations.add("tool_arguments");
  }
  const called = parts.some(({ type }) => type === "call");
  return { ...completion, parts, finish: settleFinish(completion.finish, called) };
}
