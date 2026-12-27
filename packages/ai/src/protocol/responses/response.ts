import { optionalObject, text } from "../../values/errors.ts";
import type { Adaptations } from "../ir/adaptations.ts";
import type { ThinkingDisplay } from "../ir/request.ts";
import type { GeneratedFile } from "../ir/output-details.ts";
import type { OutputPart, ResponseCodec } from "../ir/response.ts";
import {
  characterCount,
  offsetCitation,
  readSearchQuery,
  readUrlCitation,
} from "../shared/citations.ts";
import { isFileCitation, readFileCitation } from "../shared/generated-files.ts";
import { encodeOpenAILogprobs, readOpenAILogprobs } from "../shared/logprobs.ts";
import { omitMedia, OutputParts } from "../shared/output-parts.ts";
import { sealReasoning } from "../shared/reasoning-seal.ts";
import { publicUsage } from "../usage/public.ts";
import { readResponseText, readUnknownText } from "../wire/conversation-text.ts";
import { trackExactChild } from "../wire/json.ts";
import {
  fileCitation,
  imageCall,
  interpreterCall,
  readInterpreterCall,
} from "./code-interpreter.ts";
import { responsesIncompleteFinish, responsesOutcome } from "./finish.ts";
import { responsesToolItem } from "./tools.ts";

type JsonObject = Record<string, unknown>;

function reasoningText(item: JsonObject, display: ThinkingDisplay | undefined): string {
  const summary = Array.isArray(item.summary) ? item.summary : [];
  const entries =
    !summary.length && display !== "summarized" && Array.isArray(item.content)
      ? item.content
      : summary;
  return entries
    .map((entry) => optionalObject(entry).text)
    .filter((value) => typeof value === "string")
    .join("");
}

function readMessage(
  content: readonly unknown[],
  output: OutputParts,
  adaptations: Adaptations,
): void {
  for (const raw of content) {
    const part = optionalObject(raw);
    if (part.type === "refusal") {
      output.refusal(part.refusal);
      continue;
    }
    if (part.type !== "output_text") {
      output.text(readUnknownText(part, adaptations));
      continue;
    }
    if (part.annotations !== undefined && !Array.isArray(part.annotations))
      adaptations.add("citation");
    const annotations: unknown[] = Array.isArray(part.annotations) ? part.annotations : [];
    const text = readResponseText(part.text, adaptations);
    const length = characterCount(text);
    const files = annotations
      .filter(isFileCitation)
      .flatMap((annotation) => readFileCitation(annotation, adaptations) ?? []);
    const citations = annotations
      .filter((annotation) => text && !isFileCitation(annotation))
      .flatMap((annotation) => readUrlCitation(annotation, adaptations) ?? [])
      .map((citation) => offsetCitation(citation, 0, length));
    output.text(text, citations, readOpenAILogprobs(part.logprobs, adaptations));
    if (files.length) output.parts.push({ type: "files", files });
  }
}

type MessagePart = Extract<OutputPart, { type: "text" | "refusal" }>;
type PlacedOutput = {
  readonly parts: readonly Exclude<OutputPart, { type: "files" | "audio" }>[];
  readonly files: readonly GeneratedFile[];
  readonly target: number;
};

function placeFiles(source: readonly OutputPart[]): PlacedOutput {
  const files = source.flatMap((part) => (part.type === "files" ? part.files : []));
  const parts = source.filter((part) => part.type !== "files" && part.type !== "audio");
  if (files.length && !parts.some(({ type }) => type === "text"))
    parts.push({ type: "text", text: "" });
  return { parts, files, target: parts.findLastIndex(({ type }) => type === "text") };
}

function encodeMessage(part: MessagePart, index: number, files: readonly GeneratedFile[]) {
  return {
    id: `msg_${index}`,
    type: "message",
    role: "assistant",
    status: "completed",
    content: [
      part.type === "refusal"
        ? { type: "refusal", refusal: part.text }
        : {
            type: "output_text",
            text: part.text,
            annotations: [
              ...(part.annotations ?? []),
              ...files.map((file) => fileCitation(file, characterCount(part.text))),
            ],
            ...(part.logprobs ? { logprobs: encodeOpenAILogprobs(part.logprobs) } : {}),
          },
    ],
  };
}

export const responsesResponseCodec: ResponseCodec = {
  decode(body, items, { thinkingDisplay, adaptations }) {
    const output = new OutputParts(adaptations, thinkingDisplay);
    for (const raw of items) {
      const item = optionalObject(raw);
      if (item.type === "function_call") output.call(item.call_id, item.name, item.arguments);
      else if (item.type === "reasoning") output.reasoning(reasoningText(item, thinkingDisplay));
      else if (item.type === "message" && Array.isArray(item.content))
        readMessage(item.content, output, adaptations);
      else if (item.type === "web_search_call")
        output.parts.push({
          type: "search",
          id: text(item.id),
          query: readSearchQuery(item.action),
        });
      else if (item.type === "code_interpreter_call")
        output.parts.push({ type: "code", ...readInterpreterCall(item) });
      else output.text(readUnknownText(item, adaptations));
    }
    return {
      parts: output.parts,
      finish:
        body.status === undefined || body.status === "completed"
          ? undefined
          : responsesIncompleteFinish(body),
    };
  },
  encode({ id, parts: source, finish, usage }, { created, model, toolBindings, adaptations }) {
    const parts = source.filter(({ type }) => type !== "audio");
    if (parts.length < source.length) omitMedia("audio", parts.length > 0, adaptations);
    const { status, incomplete_details } = responsesOutcome(finish);
    const { parts: placed, files, target } = placeFiles(parts);
    const output = placed.map((part, index): JsonObject => {
      switch (part.type) {
        case "call":
          return responsesToolItem(part.name, part.id, part.arguments, index, toolBindings, status);
        case "reasoning":
          return {
            id: `rs_${index}`,
            type: "reasoning",
            summary: part.text ? [{ type: "summary_text", text: part.text }] : [],
            ...(part.signature || part.redacted
              ? { encrypted_content: sealReasoning(part.text, part) }
              : {}),
          };
        case "search":
          return {
            id: `ws_${index}`,
            type: "web_search_call",
            status: "completed",
            action: { type: "search", query: part.query },
          };
        case "code":
          return interpreterCall(part, index);
        case "image":
          return imageCall(part, index);
        default:
          return encodeMessage(part, index, index === target ? files : []);
      }
    });
    const response = {
      id,
      object: "response",
      created_at: created,
      model,
      status,
      error: null,
      incomplete_details,
      output,
      metadata: {},
      ...(usage ? { usage: publicUsage(usage, "responses") } : {}),
    };
    if (toolBindings) for (const item of output) trackExactChild(response, item);
    return response;
  },
};
