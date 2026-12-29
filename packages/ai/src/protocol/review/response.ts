import { optionalObject, text } from "../../values/errors.ts";
import { readChatImages } from "../chat/images.ts";
import {
  hasChatMessagePayload,
  hasEncryptedReasoningDetail,
  hasRedactedThinkingBlock,
} from "../chat/stream-codec.ts";
import { hasGeminiPartPayload } from "../gemini/stream-codec.ts";
import { hasMessagesBlockPayload } from "../messages/stream-codec.ts";
import { hasResponsesItemPayload } from "../responses/stream-codec.ts";
import { geminiMediaKind, hasMediaUsage } from "../usage/modalities.ts";
import { isExtendedClientToolCall } from "../responses/tools.ts";
import { protocols, type Operation, type Protocol, type Usage } from "../../values/vocabulary.ts";
import { copyExact } from "../wire/json.ts";
import {
  customChatReasoningPath,
  mapChatReasoning,
  readChatReasoning,
  takeStructuredReasoning,
} from "../wire/conversation-text.ts";

export type ReviewedOperation = Protocol | "completions";

export function isReviewedOperation(operation: Operation): operation is ReviewedOperation {
  return operation === "completions" || (protocols as readonly Operation[]).includes(operation);
}

type JsonObject = Record<string, unknown>;
type MapText = (text: string) => string;
export type ReviewedSection = "reasoning" | "answer";
type MapTexts = Record<ReviewedSection, MapText>;

export const reviewedSections: readonly ReviewedSection[] = ["reasoning", "answer"];

function findEditedBoundary(
  source: string,
  approved: string,
  offset: number,
  estimate: number,
): number {
  const radius = 16_384;
  const start = Math.max(0, estimate - radius);
  const window = approved.slice(start, estimate + radius);
  for (const width of [16, 8, 4]) {
    if (offset < width || source.length - offset < width) continue;
    const anchor = source.slice(offset - width, offset + width);
    const match = window.indexOf(anchor);
    if (match >= 0 && window.indexOf(anchor, match + 1) < 0) return start + match + width;
  }
  return estimate;
}

export function textBoundaryMap(source: string, approved: string): (offset: number) => number {
  if (source === approved) return (offset) => offset;
  const contained = approved.indexOf(source);
  if (contained >= 0)
    return (offset) => (offset === source.length ? approved.length : contained + offset);

  let prefix = 0;
  while (prefix < source.length && prefix < approved.length && source[prefix] === approved[prefix])
    prefix++;
  let suffix = 0;
  while (
    suffix < source.length - prefix &&
    suffix < approved.length - prefix &&
    source[source.length - 1 - suffix] === approved[approved.length - 1 - suffix]
  )
    suffix++;
  return (offset) => {
    if (offset === source.length) return approved.length;
    if (offset <= prefix) return offset;
    if (offset >= source.length - suffix) return approved.length - (source.length - offset);
    const sourceWidth = source.length - prefix - suffix;
    const approvedWidth = approved.length - prefix - suffix;
    const estimate = prefix + Math.floor(((offset - prefix) * approvedWidth) / sourceWidth);
    return findEditedBoundary(source, approved, offset, estimate);
  };
}

export function scalarBoundary(text: string, offset: number): number {
  const unit = text.charCodeAt(offset);
  const previous = text.charCodeAt(offset - 1);
  return unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
    ? offset + 1
    : offset;
}

function splitApprovedText(source: string, approved: string): (part: string) => string {
  const boundary = textBoundaryMap(source, approved);
  let sourceEnd = 0;
  let delivered = 0;
  return (part) => {
    sourceEnd += part.length;
    const end = Math.max(delivered, scalarBoundary(approved, boundary(sourceEnd)));
    const text = approved.slice(delivered, end);
    delivered = end;
    return text;
  };
}

export function withoutGeminiSourceText(candidate: JsonObject): JsonObject {
  const result = copyExact(candidate, { ...candidate });
  delete result.avgLogprobs;
  delete result.logprobsResult;
  const grounding = optionalObject(candidate.groundingMetadata);
  if (Array.isArray(grounding.groundingSupports)) {
    result.groundingMetadata = copyExact(grounding, {
      ...grounding,
      groundingSupports: grounding.groundingSupports.map((raw) => {
        const support = optionalObject(raw);
        const segment = optionalObject(support.segment);
        if (segment.text === undefined) return raw;
        const position: JsonObject = copyExact(segment, { ...segment });
        delete position.text;
        return copyExact(support, { ...support, segment: position });
      }),
    });
  }
  return result;
}

export function takeThoughtSignature(part: JsonObject): {
  rest: JsonObject;
  signature: JsonObject | undefined;
} {
  const { thoughtSignature, thought_signature: snakeSignature, ...rest } = part;
  const signature = {
    ...(thoughtSignature ? { thoughtSignature } : {}),
    ...(snakeSignature ? { thought_signature: snakeSignature } : {}),
  };
  return {
    rest: copyExact(part, rest),
    signature: Object.keys(signature).length ? signature : undefined,
  };
}

export function withoutTokenScores(value: JsonObject): JsonObject {
  if (Array.isArray(value.logprobs)) value.logprobs = [];
  return value;
}

export function appendNoticeMessage(response: JsonObject, text: string, requestId: string) {
  const output: unknown[] = Array.isArray(response.output) ? response.output : [];
  const occupied = new Set(output.map((item) => optionalObject(item).id));
  const prefix = `msg_${requestId.replaceAll("-", "")}`;
  let id = prefix;
  for (let suffix = 1; occupied.has(id); suffix++) id = `${prefix}_${suffix}`;
  const message = { id, type: "message", role: "assistant" };
  const part = { type: "output_text", text, annotations: [] };
  const item = { ...message, status: "completed", content: [part] };
  response.output = [...output, item];
  if (typeof response.output_text === "string") response.output_text += text;
  return { index: output.length, message, part, item };
}

function copyObject(value: unknown): JsonObject {
  const source = optionalObject(value);
  return copyExact(source, { ...source });
}

function mapObjects(source: unknown, map: (entry: JsonObject) => JsonObject): unknown {
  if (!Array.isArray(source)) return source;
  return source.map((entry) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? map(entry as JsonObject)
      : entry,
  );
}

function mapText(source: JsonObject, field: string, map: MapText): JsonObject {
  const text = source[field];
  return typeof text === "string" && text
    ? copyExact(source, { ...source, [field]: map(text) })
    : source;
}

function mapChatAnnotations(annotations: unknown, map: MapText): unknown {
  return mapObjects(annotations, (entry) => {
    let updated = mapText(entry, "title", map);
    if (
      updated.url_citation &&
      typeof updated.url_citation === "object" &&
      !Array.isArray(updated.url_citation)
    ) {
      const citation = mapText(updated.url_citation as JsonObject, "title", map);
      if (citation !== updated.url_citation) {
        updated = copyExact(updated, { ...updated, url_citation: citation });
      }
    }
    return updated;
  });
}

function mapChatChoice(
  choice: JsonObject,
  { reasoning, answer: map }: MapTexts,
  reasoningPath?: readonly string[],
): JsonObject {
  const result: JsonObject = copyExact(choice, { ...choice });
  delete result.logprobs;
  const customPath = customChatReasoningPath(reasoningPath);
  const [message] = mapObjects([choice.message], (source) => {
    const { rest, structured, texts } = takeStructuredReasoning(source);
    let reasoningEdited = false;
    let reviewedReasoning = "";
    const mapReasoning = (value: string) => {
      const replacement = reasoning(value);
      reviewedReasoning += value;
      reasoningEdited ||= replacement !== value;
      return replacement;
    };
    const withStandardReasoning = mapText(
      mapText(rest, "reasoning_content", mapReasoning),
      "reasoning",
      mapReasoning,
    );
    const extraPath =
      customPath && !(customPath.length === 1 && customPath[0] === "reasoning")
        ? customPath
        : undefined;
    const plainReasoning: JsonObject = extraPath
      ? mapChatReasoning(withStandardReasoning, extraPath, mapReasoning)
      : withStandardReasoning;
    for (const text of texts) if (!reviewedReasoning.includes(text)) mapReasoning(text);
    const withReasoning: JsonObject =
      structured && !reasoningEdited
        ? copyExact(source, { ...plainReasoning, ...structured })
        : plainReasoning;
    let edited = false;
    const mapContent = (value: string) => {
      const replacement = map(value);
      edited ||= replacement !== value;
      return replacement;
    };
    const content: JsonObject = Array.isArray(withReasoning.content)
      ? copyExact(withReasoning, {
          ...withReasoning,
          content: mapObjects(withReasoning.content, (part) => mapText(part, "text", mapContent)),
        })
      : mapText(withReasoning, "content", mapContent);
    let withAnnotations = content;
    if (edited) delete withAnnotations.annotations;
    else if (Array.isArray(withAnnotations.annotations)) {
      withAnnotations = copyExact(withAnnotations, {
        ...withAnnotations,
        annotations: mapChatAnnotations(withAnnotations.annotations, map),
      });
    }
    const spoken = mapText(withAnnotations, "refusal", map);
    const [audio] = mapObjects([spoken.audio], (sound) => {
      const transcribed = mapText(sound, "transcript", map);
      return typeof sound.data === "string"
        ? copyExact(transcribed, { ...transcribed, data: "" })
        : transcribed;
    }) as unknown[];
    return audio === undefined ? spoken : copyExact(spoken, { ...spoken, audio });
  }) as unknown[];
  if (message !== undefined) result.message = message;
  return result;
}

function mapCompletionChoice(choice: JsonObject, map: MapText): JsonObject {
  const result: JsonObject = copyExact(choice, { ...choice });
  delete result.logprobs;
  return mapText(result, "text", map);
}

function mapMessagesContent(source: unknown, { reasoning, answer: map }: MapTexts): unknown {
  const content = mapObjects(source, (block) => {
    if (block.type !== "thinking") return mapText(block, "text", map);
    const thought = mapText(block, "thinking", reasoning);
    return thought.thinking === block.thinking
      ? thought
      : copyExact(thought, { ...thought, signature: "" });
  });
  return mapObjects(content, (block) => {
    if (!Array.isArray(block.citations)) return block;
    const citations = mapObjects(block.citations, (entry) => mapText(entry, "cited_text", map));
    return copyExact(block, { ...block, citations });
  });
}

function mapGeminiCandidate(candidate: JsonObject, { reasoning, answer }: MapTexts): JsonObject {
  const result = withoutGeminiSourceText(candidate);
  const content = optionalObject(candidate.content);
  if (Array.isArray(content.parts)) {
    const parts = mapObjects(content.parts, (part) => {
      if (part.thought === true) {
        const thought = mapText(part, "text", reasoning);
        return thought.text === part.text ? thought : takeThoughtSignature(thought).rest;
      }
      let updated = mapText(part, "text", answer);
      for (const codeKey of ["executableCode", "executable_code"] as const) {
        const codeObj = updated[codeKey];
        if (codeObj && typeof codeObj === "object" && !Array.isArray(codeObj)) {
          const mappedCode = mapText(codeObj as JsonObject, "code", answer);
          if (mappedCode !== codeObj) {
            updated = copyExact(updated, { ...updated, [codeKey]: mappedCode });
          }
        }
      }
      for (const resKey of ["codeExecutionResult", "code_execution_result"] as const) {
        const resObj = updated[resKey];
        if (resObj && typeof resObj === "object" && !Array.isArray(resObj)) {
          const mappedRes = mapText(resObj as JsonObject, "output", answer);
          if (mappedRes !== resObj) {
            updated = copyExact(updated, { ...updated, [resKey]: mappedRes });
          }
        }
      }
      return updated;
    });
    result.content = copyExact(content, { ...content, parts });
  }
  return result;
}

function mapResponsesBody(body: JsonObject, { reasoning, answer }: MapTexts): JsonObject {
  let source = "";
  let approved = "";
  const mapPart = (part: JsonObject, map: MapText) => {
    let result = mapText(mapText(part, "text", map), "refusal", map);
    if (part.type === "output_text" && typeof part.text === "string") {
      source += part.text;
      approved += String(result.text);
      if (result.text !== part.text && Array.isArray(part.annotations)) result.annotations = [];
      else if (Array.isArray(result.annotations)) {
        result = copyExact(result, {
          ...result,
          annotations: mapObjects(result.annotations, (entry) => mapText(entry, "title", map)),
        });
      }
    }
    return withoutTokenScores(copyExact(result, { ...result }));
  };
  const output = mapObjects(body.output, (item) => {
    let result: JsonObject = copyExact(item, { ...item });
    const map = item.type === "reasoning" ? reasoning : answer;
    for (const field of ["summary", "content"])
      if (Array.isArray(item[field]))
        result[field] = mapObjects(item[field], (part) => mapPart(part, map));
    result = mapText(result, "text", map);
    if (item.type === "code_interpreter_call") {
      result = mapText(result, "code", answer);
      if (Array.isArray(result.outputs)) {
        result = copyExact(result, {
          ...result,
          outputs: mapObjects(result.outputs, (entry) => mapText(entry, "logs", answer)),
        });
      }
    }
    return result;
  });
  const result: JsonObject = copyExact(body, { ...body, output });
  return body.output_text === source
    ? copyExact(result, { ...result, output_text: approved })
    : mapText(result, "output_text", answer);
}

function mapResponseTexts(
  body: JsonObject,
  operation: ReviewedOperation,
  map: MapTexts,
  reasoningPath?: readonly string[],
): JsonObject {
  if (operation === "responses") return mapResponsesBody(body, map);
  if (operation === "messages")
    return copyExact(body, { ...body, content: mapMessagesContent(body.content, map) });
  if (operation === "chat" || operation === "completions") {
    const choices = mapObjects(body.choices, (choice) =>
      operation === "chat"
        ? mapChatChoice(choice, map, reasoningPath)
        : mapCompletionChoice(choice, map.answer),
    );
    return copyExact(body, { ...body, choices });
  }
  const candidates = mapObjects(body.candidates, (entry) => mapGeminiCandidate(entry, map));
  return copyExact(body, { ...body, candidates });
}

const keepText: MapText = (text) => text;

function mapSection(section: ReviewedSection, map: MapText): MapTexts {
  return { reasoning: keepText, answer: keepText, [section]: map };
}

export function extractResponseText(
  body: JsonObject,
  operation: ReviewedOperation,
  section: ReviewedSection,
  reasoningPath?: readonly string[],
): string {
  const texts: string[] = [];
  const collect = (text: string) => {
    texts.push(text);
    return text;
  };
  mapResponseTexts(body, operation, mapSection(section, collect), reasoningPath);
  return texts.join("");
}

export function hasGeneratedResponseOutput(
  body: JsonObject,
  operation: Operation,
  reasoningPath?: readonly string[],
  usage?: Usage,
): boolean {
  if (!isReviewedOperation(operation))
    return [body.data, body.results, body.embeddings, body.text].some(
      (result) => (Array.isArray(result) || typeof result === "string") && result.length > 0,
    );
  const has = (items: unknown, matches: (item: JsonObject) => boolean) =>
    Array.isArray(items) && items.some((item) => matches(optionalObject(item)));
  const named = (name: unknown) => typeof name === "string" && name.trim().length > 0;
  if (
    reviewedSections.some((section) => extractResponseText(body, operation, section, reasoningPath))
  )
    return true;
  if (operation === "chat") {
    return has(body.choices, (choice) => {
      const message = optionalObject(choice.message);
      const data = optionalObject(message.audio).data;
      return (
        named(optionalObject(message.function_call).name) ||
        has(
          message.tool_calls,
          (call) =>
            named(optionalObject(call.function).name) || named(optionalObject(call.custom).name),
        ) ||
        Boolean(readChatReasoning(message, reasoningPath) || text(message.reasoning)) ||
        (typeof data === "string" && data.length > 0 && !hasMediaUsage("audio", usage)) ||
        (readChatImages(message.images).length > 0 && !hasMediaUsage("image", usage)) ||
        hasChatMessagePayload(message, reasoningPath)
      );
    });
  }
  if (operation === "responses")
    return has(body.output, (item) => {
      const payload = hasResponsesItemPayload(item);
      return (
        (item.type === "function_call" && named(item.name)) ||
        isExtendedClientToolCall(item) ||
        Boolean(payload?.other || (payload?.image && !hasMediaUsage("image", usage)))
      );
    });
  if (operation === "messages")
    return has(
      body.content,
      (part) =>
        (part.type === "tool_use" && named(part.name)) ||
        (part.type === "redacted_thinking" && text(part.data).length > 0) ||
        (part.type === "server_tool_use" && Object.keys(optionalObject(part.input)).length > 0) ||
        hasMessagesBlockPayload(part),
    );
  if (operation === "gemini")
    return has(body.candidates, (candidate) =>
      has(optionalObject(candidate.content).parts, (part) => {
        const media = geminiMediaKind(part);
        return Boolean(
          named(optionalObject(part.functionCall ?? part.function_call).name) ||
          (media && !hasMediaUsage(media, usage)) ||
          hasGeminiPartPayload(part),
        );
      }),
    );
  return false;
}

export function hasNonTextResponseOutput(
  body: JsonObject,
  protocol: Protocol,
  _reasoningPath?: readonly string[],
): boolean {
  const has = (items: unknown, matches: (item: JsonObject) => boolean) =>
    Array.isArray(items) && items.some((item) => matches(optionalObject(item)));
  if (protocol === "chat") {
    return has(body.choices, (choice) => {
      const message = optionalObject(choice.message);
      const data = optionalObject(message.audio).data;
      return (
        (typeof data === "string" && data.length > 0) ||
        readChatImages(message.images).length > 0 ||
        hasRedactedThinkingBlock(message.thinking_blocks) ||
        hasEncryptedReasoningDetail(message.reasoning_details)
      );
    });
  }
  if (protocol === "responses") {
    return has(body.output, (item) => {
      const payload = hasResponsesItemPayload(item);
      return Boolean(
        isExtendedClientToolCall(item) ||
        item.type === "code_interpreter_call" ||
        payload?.image ||
        payload?.audio ||
        (item.type === "reasoning" && text(item.encrypted_content).length > 0),
      );
    });
  }
  if (protocol === "messages") {
    return has(body.content, (part) => {
      const type = text(part.type);
      return (
        (type === "redacted_thinking" && text(part.data).length > 0) ||
        type === "image" ||
        type === "audio" ||
        type === "document" ||
        type === "code_execution_tool_result" ||
        type === "bash_code_execution_tool_result" ||
        type === "text_editor_code_execution_tool_result"
      );
    });
  }
  return has(body.candidates, (candidate) =>
    has(optionalObject(candidate.content).parts, (part) =>
      Boolean(
        geminiMediaKind(part) ||
        text(optionalObject(part.executableCode ?? part.executable_code).code).length > 0,
      ),
    ),
  );
}

function appendResponseText(
  body: JsonObject,
  operation: ReviewedOperation,
  text: string,
  requestId: string,
): JsonObject {
  const result: JsonObject = copyExact(body, { ...body });
  if (operation === "responses") {
    appendNoticeMessage(result, text, requestId);
    return result;
  }
  if (operation === "messages") {
    const content = Array.isArray(body.content) ? body.content : [];
    result.content = [...content, { type: "text", text }];
    return result;
  }
  const field = operation === "gemini" ? "candidates" : "choices";
  const entries = Array.isArray(body[field]) ? body[field] : [];
  if (!entries.length) return body;
  const first = copyObject(entries[0]);
  if (operation === "completions") first.text = text;
  else if (operation === "chat") {
    const message = optionalObject(first.message);
    first.message = copyExact(message, { ...message, content: text });
  } else {
    const content = optionalObject(first.content);
    const parts = Array.isArray(content.parts) ? content.parts : [];
    first.content = copyExact(content, { role: "model", ...content, parts: [...parts, { text }] });
  }
  result[field] = [first, ...entries.slice(1)];
  return result;
}

export function replaceResponseText(
  body: JsonObject,
  operation: ReviewedOperation,
  section: ReviewedSection,
  source: string,
  approved: string,
  requestId: string,
  reasoningPath?: readonly string[],
): JsonObject {
  return source
    ? mapResponseTexts(
        body,
        operation,
        mapSection(section, splitApprovedText(source, approved)),
        reasoningPath,
      )
    : appendResponseText(body, operation, approved, requestId);
}
