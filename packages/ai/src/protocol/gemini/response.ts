import { optionalObject, text } from "../../values/errors.ts";
import { readFinish } from "../ir/finish.ts";
import type { Adaptations } from "../ir/adaptations.ts";
import type { GeneratedAudio, GeneratedImage } from "../ir/output-details.ts";
import type { CompletionCandidate, OutputPart, ResponseCodec } from "../ir/response.ts";
import { characterCount, offsetCitation } from "../shared/citations.ts";
import {
  collectCitations,
  collectLogprobs,
  joinedText,
  OutputParts,
  parseCallArguments,
  withoutBrokenCalls,
  withoutRefusals,
} from "../shared/output-parts.ts";
import { sealReasoning } from "../shared/reasoning-seal.ts";
import { publicUsage } from "../usage/public.ts";
import { readUnknownText } from "../wire/conversation-text.ts";
import { blockedPrompt } from "../wire/finish.ts";
import { trackExactChild } from "../wire/json.ts";
import { GeminiCodeRuns, geminiCodeParts } from "./code-execution.ts";
import { geminiLogprobs, readGeminiLogprobs } from "./logprobs.ts";
import { signedGeminiCallId } from "./call-id.ts";
import { geminiFinishes, geminiFinishReason } from "./finish.ts";
import { groundingMetadata, readGrounding } from "./grounding.ts";

export function isGeminiThoughtMetadata(part: Record<string, unknown>): boolean {
  return (
    (part.thought === true ||
      typeof part.thoughtSignature === "string" ||
      typeof part.thought_signature === "string") &&
    Object.keys(part).every(
      (key) => key === "thought" || key === "thoughtSignature" || key === "thought_signature",
    )
  );
}

export function readGeminiImage(part: Record<string, unknown>): GeneratedImage | undefined {
  const { mimeType, mime_type, data } = optionalObject(part.inlineData ?? part.inline_data);
  const mime = mimeType ?? mime_type;
  return typeof mime === "string" && mime.startsWith("image/") && typeof data === "string" && data
    ? { mime, data }
    : undefined;
}

export function readGeminiAudio(part: Record<string, unknown>): GeneratedAudio | undefined {
  const { mimeType, mime_type, data } = optionalObject(part.inlineData ?? part.inline_data);
  const mime = mimeType ?? mime_type;
  return typeof mime === "string" && mime.startsWith("audio/") && typeof data === "string" && data
    ? { mime, data }
    : undefined;
}

export function applyGrounding(parts: OutputPart[], metadata: unknown): void {
  if (!metadata) return;
  const answer = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  const { queries, citations } = readGrounding(metadata, answer);
  let offset = 0;
  for (const part of parts) {
    if (part.type !== "text") continue;
    const start = offset;
    offset += characterCount(part.text);
    const annotations = citations.flatMap((citation) =>
      citation.start_index >= start && citation.end_index <= offset
        ? [offsetCitation(citation, -start, offset)]
        : [],
    );
    if (annotations.length) part.annotations = annotations;
  }
  parts.unshift(
    ...queries.map((query) => ({ type: "search" as const, id: crypto.randomUUID(), query })),
  );
}

function encodeCandidate(
  source: CompletionCandidate,
  index: number,
  exactArgs: object[],
  adaptations: Adaptations,
) {
  const { parts, finish } = withoutBrokenCalls(withoutRefusals(source), adaptations);
  const queries: string[] = [];
  const encoded: Record<string, unknown>[] = [];
  for (const part of parts)
    switch (part.type) {
      case "search":
        if (part.query) queries.push(part.query);
        break;
      case "call": {
        const args = parseCallArguments(part.arguments) ?? {};
        exactArgs.push(args);
        encoded.push({ functionCall: { id: part.id, name: part.name, args } });
        break;
      }
      case "reasoning": {
        const thoughtSignature = sealReasoning(part.text, part);
        encoded.push({
          text: part.text,
          thought: true,
          ...(thoughtSignature ? { thoughtSignature } : {}),
        });
        break;
      }
      case "files":
        break;
      case "code":
        encoded.push(...geminiCodeParts(part));
        break;
      case "image":
      case "audio":
        encoded.push({ inlineData: { mimeType: part.mime, data: part.data } });
        break;
      default:
        encoded.push({ text: part.text });
    }
  const grounding = groundingMetadata(queries, collectCitations(parts), joinedText(parts, "text"));
  return {
    index,
    content: { role: "model", parts: encoded },
    ...(grounding ? { groundingMetadata: grounding } : {}),
    ...geminiLogprobs(collectLogprobs(parts)),
    finishReason: geminiFinishReason(finish),
  };
}

export const geminiResponseCodec: ResponseCodec = {
  decode(body, candidates, { thinkingDisplay, adaptations }) {
    if (blockedPrompt(body)) return { parts: [], finish: "content_filter" };
    const output = new OutputParts(adaptations, thinkingDisplay);
    const candidate = optionalObject(candidates[0]);
    const runs = new GeminiCodeRuns();
    const { parts } = optionalObject(candidate.content);
    for (const raw of Array.isArray(parts) ? parts : []) {
      const part = optionalObject(raw);
      if (typeof part.text === "string") {
        if (part.thought === true) output.reasoning(part.text);
        else output.text(part.text);
      } else if (part.functionCall || part.function_call) {
        const call = optionalObject(part.functionCall ?? part.function_call);
        const id = text(call.id);
        const signature = part.thoughtSignature ?? part.thought_signature;
        output.call(signedGeminiCallId(id, signature) ?? id, call.name, call.args);
      } else if (!isGeminiThoughtMetadata(part)) {
        const finished = runs.read(part);
        const image = finished ? undefined : readGeminiImage(part);
        const audio = finished || image ? undefined : readGeminiAudio(part);
        if (finished) for (const run of finished) output.parts.push({ type: "code", ...run });
        else if (image) output.parts.push({ type: "image", ...image });
        else if (audio) output.parts.push({ type: "audio", ...audio });
        else output.text(readUnknownText(part, adaptations));
      }
    }
    for (const run of runs.unanswered()) output.parts.push({ type: "code", ...run });
    const logprobs = readGeminiLogprobs(candidate.logprobsResult, adaptations);
    const answer = output.parts.find((part) => part.type === "text");
    if (logprobs && answer?.type === "text") answer.logprobs = logprobs;
    applyGrounding(output.parts, candidate.groundingMetadata);
    const answered = output.parts.length > 0;
    return {
      parts: output.parts,
      finish: readFinish(candidate.finishReason, geminiFinishes, answered),
    };
  },
  encode({ index, parts, finish, usage, alternatives = [] }, { adaptations }) {
    const exactArgs: object[] = [];
    const body = {
      candidates: [{ index, parts, finish }, ...alternatives].map((candidate, position) =>
        encodeCandidate(candidate, candidate.index ?? position, exactArgs, adaptations),
      ),
      ...(usage ? { usageMetadata: publicUsage(usage, "gemini") } : {}),
    };
    for (const args of exactArgs) trackExactChild(body, args);
    return body;
  },
};
