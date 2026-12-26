import { isIncomplete } from "../ir/finish.ts";
import {
  newCallId,
  type CompletionCandidate,
  type OutputPart,
  type TextOutputPart,
} from "../ir/response.ts";
import { parseProviderJson } from "../wire/json.ts";
import type { TokenLogprob } from "../ir/output-details.ts";
import type { ThinkingDisplay } from "../ir/request.ts";
import { requireResponseText } from "../wire/conversation-text.ts";
import { ModelError, providerObject, text } from "../../values/errors.ts";
import { characterCount, offsetCitation, readUrlCitation, type UrlCitation } from "./citations.ts";
import { jsonArguments } from "./tools.ts";

export function readUpstreamRefusal(value: unknown): string {
  if (typeof value !== "string")
    throw new ModelError(502, "invalid_upstream", "Invalid upstream refusal");
  return value;
}

export class OutputParts {
  readonly parts: OutputPart[] = [];

  constructor(private readonly thinkingDisplay?: ThinkingDisplay) {}

  text(
    value: unknown,
    annotations?: TextOutputPart["annotations"],
    logprobs?: TokenLogprob[],
  ): void {
    const content = requireResponseText(value);
    if (content || annotations?.length)
      this.parts.push({
        type: "text",
        text: content,
        ...(annotations?.length ? { annotations } : {}),
        ...(logprobs ? { logprobs } : {}),
      });
  }

  refusal(value: unknown): void {
    const refusal = readUpstreamRefusal(value);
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
    for (const raw of part.annotations ?? [])
      annotations.push(offsetCitation(readUrlCitation(raw), offset, length));
    offset += length;
  }
  return annotations;
}

export function collectLogprobs(parts: readonly OutputPart[]): TokenLogprob[] {
  return parts.flatMap((part) => (part.type === "text" ? (part.logprobs ?? []) : []));
}

export function parseCallArguments(args: string): Record<string, unknown> {
  return providerObject(parseProviderJson(args.trim() ? args : "{}"));
}

export function hasParsableArguments(args: string): boolean {
  try {
    parseCallArguments(args);
    return true;
  } catch {
    return false;
  }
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

export function withoutTruncatedCall<T extends CompletionCandidate>(completion: T): T {
  const last = completion.parts.at(-1);
  if (
    !isIncomplete(completion.finish) ||
    last?.type !== "call" ||
    hasParsableArguments(last.arguments)
  )
    return completion;
  return { ...completion, parts: completion.parts.slice(0, -1) };
}
