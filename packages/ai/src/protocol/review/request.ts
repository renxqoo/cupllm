import { isPlainObject, ModelError, text as readText } from "../../values/errors.ts";
import { protocols, type Operation } from "../../values/vocabulary.ts";
import { readInlineText } from "../shared/document.ts";
import { copyExact } from "../wire/json.ts";

type JsonObject = Record<string, unknown>;
type MapValue = (value: unknown) => Promise<unknown>;

export type TextTransform = (text: string) => Promise<{ blocked: boolean; text: string }>;

const blocked = Symbol("blocked");
const textFields = [
  "text",
  "refusal",
  "stdout",
  "stderr",
  "logs",
  "title",
  "context",
  "filename",
  "code",
  "transcript",
];
const contentFields = [
  "content",
  "output",
  "outputs",
  "parts",
  "summary",
  "thinking_blocks",
  "reasoning_details",
];
const conversationFields = [
  "system",
  "instructions",
  "messages",
  "input",
  "contents",
  "systemInstruction",
  "system_instruction",
];
const promptFields = [
  "prompt",
  "negative_prompt",
  "suffix",
  "input",
  "text",
  "lyrics",
  "instructions",
];

async function mapFields(
  source: JsonObject,
  fields: Iterable<string>,
  map: MapValue,
): Promise<JsonObject> {
  let result = source;
  for (const field of fields) {
    const value = source[field];
    if (value === undefined || value === null) continue;
    const mapped = await map(value);
    if (mapped === value) continue;
    if (result === source) result = copyExact(source, { ...source });
    result[field] = mapped;
  }
  return result;
}

async function mapEntries(source: unknown[], map: MapValue): Promise<unknown[]> {
  let result = source;
  for (const [index, value] of source.entries()) {
    const mapped = await map(value);
    if (mapped === value) continue;
    if (result === source) result = copyExact(source, [...source]);
    result[index] = mapped;
  }
  return result;
}

function createReviewer(transform: TextTransform) {
  const reviewText: MapValue = async (value) => {
    if (typeof value !== "string" || !value) return value;
    const result = await transform(value);
    if (result.blocked) throw blocked;
    return result.text;
  };

  const reviewJson: MapValue = async (value) => {
    if (Array.isArray(value)) return mapEntries(value, reviewJson);
    if (isPlainObject(value)) return mapFields(value, Object.keys(value), reviewJson);
    return reviewText(value);
  };

  async function reviewInlineText(owner: JsonObject, field: string, mime?: unknown) {
    const inline = readInlineText(owner[field], mime);
    if (!inline) return owner;
    const approved = await reviewText(inline.text);
    if (approved === inline.text) return owner;
    const encoded = inline.base64
      ? Buffer.from(String(approved)).toString("base64")
      : encodeURIComponent(String(approved));
    return copyExact(owner, { ...owner, [field]: inline.prefix + encoded });
  }

  const reviewSource: MapValue = async (value) => {
    if (!isPlainObject(value)) return value;
    if (value.type === "base64") return reviewInlineText(value, "data", value.media_type);
    return mapFields(value, value.type === "text" ? ["data"] : ["content"], reviewContent);
  };

  const reviewMedia: MapValue = async (value) =>
    isPlainObject(value)
      ? reviewInlineText(value, "data", value.mimeType ?? value.mime_type)
      : value;

  const reviewFunctionResult: MapValue = async (value) =>
    isPlainObject(value)
      ? mapFields(await mapFields(value, ["response"], reviewJson), ["parts"], reviewContent)
      : value;

  async function reviewPart(source: JsonObject): Promise<JsonObject> {
    let part = await mapFields(source, textFields, reviewText);
    if (part.type === "thinking" && !readText(part.signature))
      part = await mapFields(part, ["thinking"], reviewText);
    part = await mapFields(part, ["reasoning", "reasoning_content"], reviewText);
    part = await mapFields(part, contentFields, reviewContent);
    part = await mapFields(
      part,
      [
        "codeExecutionResult",
        "code_execution_result",
        "executableCode",
        "executable_code",
        "audio",
        "input_audio",
      ],
      reviewContent,
    );
    part = await mapFields(part, ["source"], reviewSource);
    part = await mapFields(part, ["inlineData", "inline_data"], reviewMedia);
    part = await mapFields(part, ["file"], async (file) =>
      isPlainObject(file) ? reviewInlineText(file, "file_data") : file,
    );
    part = await reviewInlineText(part, "file_data");
    return mapFields(part, ["functionResponse", "function_response"], reviewFunctionResult);
  }

  async function reviewContent(value: unknown): Promise<unknown> {
    if (Array.isArray(value)) return mapEntries(value, reviewContent);
    return isPlainObject(value) ? reviewPart(value) : reviewText(value);
  }

  return { reviewContent, reviewJson };
}

function hasTokenIds(value: unknown): boolean {
  return typeof value === "number" || (Array.isArray(value) && value.some(hasTokenIds));
}

export async function transformRequestTexts(
  body: JsonObject,
  operation: Operation,
  transform: TextTransform,
): Promise<{ blocked: boolean; body: JsonObject }> {
  const { reviewContent, reviewJson } = createReviewer(transform);
  const isConversation = (protocols as readonly Operation[]).includes(operation);
  if (!isConversation && (hasTokenIds(body.prompt) || hasTokenIds(body.input)))
    throw new ModelError(
      400,
      "invalid_request",
      "Token ID input is not supported while input review is enabled",
    );
  try {
    const reviewed = await mapFields(
      body,
      isConversation ? conversationFields : promptFields,
      reviewContent,
    );
    return {
      blocked: false,
      body: isConversation
        ? reviewed
        : await mapFields(reviewed, ["query", "documents"], reviewJson),
    };
  } catch (error) {
    if (error === blocked) return { blocked: true, body };
    throw error;
  }
}
