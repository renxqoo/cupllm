import { ModelError, optionalObject, providerObject as object, text } from "../../values/errors.ts";
import type { ThinkingDisplay } from "../ir/request.ts";
import type { GeneratedFile } from "../ir/output-details.ts";
import type { OutputPart, ResponseCodec } from "../ir/response.ts";
import { characterCount, readSearchQuery } from "../shared/citations.ts";
import { isFileCitation, readFileCitation } from "../shared/generated-files.ts";
import { encodeOpenAILogprobs, readOpenAILogprobs } from "../shared/logprobs.ts";
import { OutputParts } from "../shared/output-parts.ts";
import { sealReasoning } from "../shared/reasoning-seal.ts";
import { publicUsage } from "../usage/public.ts";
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

function readMessage(content: readonly unknown[], output: OutputParts): void {
  for (const raw of content) {
    const part = object(raw);
    if (part.type === "refusal") {
      output.refusal(part.refusal);
      continue;
    }
    if (part.type !== "output_text")
      throw new ModelError(502, "conversion_loss", "Unsupported Responses output part");
    const { annotations } = part;
    if (annotations !== undefined && !Array.isArray(annotations))
      throw new ModelError(502, "invalid_upstream", "Invalid Responses annotations");
    if (annotations?.some((annotation) => !isFileCitation(annotation)) && !part.text)
      throw new ModelError(502, "invalid_upstream", "Missing annotated Responses text");
    const files = (annotations ?? []).filter(isFileCitation).map(readFileCitation);
    const citations = annotations?.filter((annotation) => !isFileCitation(annotation));
    output.text(part.text, citations, readOpenAILogprobs(part.logprobs));
    if (files.length) output.parts.push({ type: "files", files });
  }
}

type MessagePart = Extract<OutputPart, { type: "text" | "refusal" }>;
type PlacedOutput = {
  readonly parts: readonly Exclude<OutputPart, { type: "files" }>[];
  readonly files: readonly GeneratedFile[];
  readonly target: number;
};

function placeFiles(source: readonly OutputPart[]): PlacedOutput {
  const files = source.flatMap((part) => (part.type === "files" ? part.files : []));
  const parts = source.filter((part) => part.type !== "files");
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

export function unsupportedAudio(): ModelError {
  return new ModelError(
    502,
    "conversion_loss",
    "The Responses protocol cannot carry generated audio",
  );
}

export const responsesResponseCodec: ResponseCodec = {
  decode(body, items, { thinkingDisplay }) {
    const output = new OutputParts(thinkingDisplay);
    for (const raw of items) {
      const item = object(raw);
      if (item.type === "function_call") output.call(item.call_id, item.name, item.arguments);
      else if (item.type === "reasoning") output.reasoning(reasoningText(item, thinkingDisplay));
      else if (item.type === "message" && Array.isArray(item.content))
        readMessage(item.content, output);
      else if (item.type === "web_search_call")
        output.parts.push({
          type: "search",
          id: text(item.id),
          query: readSearchQuery(item.action),
        });
      else if (item.type === "code_interpreter_call")
        output.parts.push({ type: "code", ...readInterpreterCall(item) });
      else throw new ModelError(502, "conversion_loss", "Unsupported Responses output item");
    }
    return {
      parts: output.parts,
      finish: body.status === "incomplete" ? responsesIncompleteFinish(body) : undefined,
    };
  },
  encode({ id, parts, finish, usage }, { created, model, responsesToolBindings }) {
    const { status, incomplete_details } = responsesOutcome(finish);
    const { parts: placed, files, target } = placeFiles(parts);
    const output = placed.map((part, index): JsonObject => {
      switch (part.type) {
        case "call":
          return responsesToolItem(
            part.name,
            part.id,
            part.arguments,
            index,
            responsesToolBindings,
            status,
          );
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
        case "audio":
          throw unsupportedAudio();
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
    if (responsesToolBindings) for (const item of output) trackExactChild(response, item);
    return response;
  },
};
