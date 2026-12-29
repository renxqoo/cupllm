import { isPlainObject, ModelError, optionalObject, text } from "../../values/errors.ts";
import { copyExact, parseProviderJson, trackExactChild } from "../wire/json.ts";
import { encodeSSE, SSEParser } from "../wire/sse.ts";

type JsonObject = Record<string, unknown>;

export interface StoredTurn {
  readonly input: readonly unknown[];
  readonly response: JsonObject;
}

export interface ResponseContinuation {
  readonly previousResponseId: string | undefined;
  readonly conversationId: string | undefined;
  readonly background: boolean;
  readonly store: boolean;
  readonly body: JsonObject;
}

export interface StoredResponseIdentity {
  readonly id: string;
  readonly previousResponseId: string | null;
  readonly conversationId: string | null;
  readonly background: boolean;
  readonly store: boolean;
}

const finalEvents = new Set(["response.completed", "response.incomplete"]);
const identifiedItems = new Set(["message", "function_call", "custom_tool_call"]);
const encoder = new TextEncoder();
const maxEventBytes = 128 * 1024 * 1024;

function invalidRequest(message: string): never {
  throw new ModelError(400, "invalid_request", message);
}

export function readResponseContinuation(source: JsonObject): ResponseContinuation {
  const {
    previous_response_id: previous,
    conversation,
    background,
    background_options: backgroundOptions,
    store,
    ...rest
  } = source;
  if (store !== undefined && store !== null && typeof store !== "boolean")
    invalidRequest("store must be a boolean");
  const continues = previous !== undefined && previous !== null;
  if (continues && (typeof previous !== "string" || !previous))
    invalidRequest("previous_response_id must be a response ID");
  const conversationId = readConversationId(conversation);
  if (continues && conversationId !== undefined)
    invalidRequest("previous_response_id cannot be combined with conversation");
  if (background !== undefined && background !== null && typeof background !== "boolean")
    invalidRequest("background must be a boolean");
  const window = optionalObject(backgroundOptions).completion_window;
  if (window !== undefined && window !== null && window !== "soonest")
    throw new ModelError(
      422,
      "unsupported_capability",
      "Only the soonest background completion window is supported",
    );
  const body = copyExact(source, store === undefined ? rest : { ...rest, store: false });
  return {
    previousResponseId: continues ? (previous as string) : undefined,
    conversationId,
    background: background === true,
    store: store !== false,
    body,
  };
}

function readConversationId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const id = typeof value === "string" ? value : optionalObject(value).id;
  return typeof id === "string" && id
    ? id
    : invalidRequest("conversation must be a conversation ID or an object with an id");
}

function itemContent(item: JsonObject): unknown {
  const { content, role } = item;
  if (typeof content !== "string") return content;
  return [{ type: role === "assistant" ? "output_text" : "input_text", text: content }];
}

export function conversationItem(value: unknown): JsonObject {
  if (!isPlainObject(value)) return invalidRequest("Every conversation item must be an object");
  const { id: _id, ...item } = value;
  if (item.type === "item_reference")
    return invalidRequest("item_reference items cannot be stored in a conversation");
  if (item.type !== undefined && item.type !== "message") {
    if (typeof item.type !== "string" || !item.type)
      return invalidRequest("Every conversation item needs a type");
    return item.type === "mcp_approval_request" ? value : copyExact(value, item);
  }
  if (typeof item.role !== "string" || item.content === undefined)
    return invalidRequest("A conversation message needs a role and content");
  return copyExact(value, { ...item, type: "message", content: itemContent(item) });
}

export function responseInputItems(input: unknown): readonly unknown[] {
  if (input === undefined || input === null) return [];
  if (typeof input === "string")
    return [{ type: "message", role: "user", content: [{ type: "input_text", text: input }] }];
  return Array.isArray(input) ? input : invalidRequest("input must be a string or an array");
}

function replayedOutput(response: JsonObject): unknown[] {
  if (!Array.isArray(response.output)) return [];
  return response.output.flatMap((raw) => {
    const item = optionalObject(raw);
    if (item.type === "reasoning" && !item.encrypted_content) return [];
    if (!identifiedItems.has(String(item.type))) return [raw];
    const { id: _id, ...rest } = item;
    return [copyExact(item, rest)];
  });
}

export function storedTurnItems({ input, response }: StoredTurn): unknown[] {
  return [...input, ...replayedOutput(response)];
}

export function continueResponseRequest(
  body: JsonObject,
  turns: readonly StoredTurn[],
): { body: JsonObject; historyLength: number } {
  const history = turns.flatMap(storedTurnItems);
  const input = [...history, ...responseInputItems(body.input)];
  for (const item of input) if (item && typeof item === "object") trackExactChild(input, item);
  return {
    body: trackExactChild(copyExact(body, { ...body, input }), input),
    historyLength: history.length,
  };
}

function identify(response: JsonObject, identity: StoredResponseIdentity): JsonObject {
  return copyExact(response, {
    ...response,
    id: identity.id,
    previous_response_id: identity.previousResponseId,
    ...(identity.conversationId === null ? {} : { conversation: { id: identity.conversationId } }),
    ...(identity.background ? { background: true } : {}),
    store: identity.store,
  });
}

function markUnsaved(response: JsonObject): void {
  response.store = false;
  if (response.conversation) response.conversation = null;
}

export async function storeUnaryResponse(
  body: JsonObject,
  identity: StoredResponseIdentity,
  save: (response: JsonObject) => Promise<boolean>,
): Promise<JsonObject> {
  const response = identify(body, identity);
  if (!(await save(response))) markUnsaved(response);
  return response;
}

export function createStoredResponseStream(
  identity: StoredResponseIdentity,
  save: (response: JsonObject) => Promise<boolean>,
): TransformStream<Uint8Array, Uint8Array> {
  const parser = new SSEParser(maxEventBytes);
  async function relay(
    bytes: Uint8Array,
    final: boolean,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): Promise<void> {
    const { events, error } = parser.read(bytes, final);
    for (const event of events) {
      const parsed = event.data.includes('"response"') ? parseProviderJson(event.data) : undefined;
      const body = isPlainObject(parsed) ? parsed : undefined;
      if (!body || !isPlainObject(body.response)) {
        controller.enqueue(event.wireBytes ?? encoder.encode(event.wire));
        continue;
      }
      const response = identify(body.response, identity);
      const eventType = text(body.type, event.event);
      if (finalEvents.has(eventType) && !(await save(response))) markUnsaved(response);
      const frame = trackExactChild(copyExact(body, { ...body, response }), response);
      controller.enqueue(encodeSSE(frame, event.event === "message" ? undefined : event.event));
    }
    if (error) throw error;
  }
  return new TransformStream({
    transform: (chunk, controller) => relay(chunk, false, controller),
    flush: (controller) => relay(new Uint8Array(0), true, controller),
  });
}
