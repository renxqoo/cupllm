import { isPlainObject, optionalObject, text } from "../../values/errors.ts";
import { copyExact, parseProviderJson, trackExactChild } from "../wire/json.ts";
import { encodeSSE, SSEParser } from "../wire/sse.ts";
import { responseSequence } from "./sequence.ts";
import type { StoredResponseIdentity } from "./stored.ts";

type JsonObject = Record<string, unknown>;

export type ResponseFailure = { readonly code: string; readonly message: string };

export interface RecordedEvent {
  readonly sequence: number;
  readonly wire: string;
}

const maxEventBytes = 128 * 1024 * 1024;
const finalEvents = new Set([
  "response.completed",
  "response.incomplete",
  "response.failed",
  "error",
]);
const decoder = new TextDecoder();

export function queuedResponse(
  request: JsonObject,
  identity: StoredResponseIdentity,
  model: string,
): JsonObject {
  return {
    id: identity.id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "queued",
    background: true,
    model,
    output: [],
    error: null,
    incomplete_details: null,
    instructions: request.instructions ?? null,
    metadata: isPlainObject(request.metadata) ? request.metadata : {},
    previous_response_id: identity.previousResponseId,
    ...(identity.conversationId === null ? {} : { conversation: { id: identity.conversationId } }),
    store: identity.store,
    usage: null,
  };
}

export function responseWithStatus(
  response: JsonObject,
  status: string,
  failure?: ResponseFailure,
): JsonObject {
  if (response.status === status && !failure) return response;
  return copyExact(response, { ...response, status, ...(failure ? { error: failure } : {}) });
}

export function failedResponseEvent(response: JsonObject, sequence: number): Uint8Array {
  const type = "response.failed";
  return encodeSSE(trackExactChild({ type, sequence_number: sequence, response }, response), type);
}

export function readResponseFailure(body: unknown): ResponseFailure | undefined {
  const source = optionalObject(body);
  const error = optionalObject(optionalObject(source.response).error ?? source.error ?? source);
  const message = text(error.message);
  return message ? { code: text(error.code) || "server_error", message } : undefined;
}

export class ResponseEventRecorder {
  private readonly parser = new SSEParser(maxEventBytes);
  private next = 0;
  private ended = false;
  failure: ResponseFailure | undefined;

  get failureSequence(): number | undefined {
    return this.ended ? undefined : this.next;
  }

  read(bytes: Uint8Array, final = false): RecordedEvent[] {
    const { events, error } = this.parser.read(bytes, final);
    const recorded = events.flatMap((event): RecordedEvent[] => {
      if (!event.data || event.data === "[DONE]") return [];
      const body = optionalObject(parseProviderJson(event.data));
      const type = text(body.type) || event.event;
      const sequence = responseSequence(body, this.next);
      this.next = sequence + 1;
      this.ended ||= finalEvents.has(type);
      if (type === "response.failed" || type === "error")
        this.failure = readResponseFailure(body) ?? this.failure;
      const wire =
        sequence === body.sequence_number
          ? event.wire
          : decoder.decode(
              encodeSSE(copyExact(body, { ...body, sequence_number: sequence }), type),
            );
      return [{ sequence, wire }];
    });
    if (error) throw error;
    return recorded;
  }
}

export function endsResponseStream(wire: string): boolean {
  const type = /^event: ?(\S+)/m.exec(wire)?.[1];
  if (type) return finalEvents.has(type);
  const data = /^data: ?(.*)$/m.exec(wire)?.[1];
  return data !== undefined && finalEvents.has(text(optionalObject(parseProviderJson(data)).type));
}
