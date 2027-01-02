import { ModelError, optionalObject } from "../../values/errors.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import { stringifyExact } from "./json.ts";
import { hasConversationCompletion } from "./finish.ts";
import { readChatReasoning } from "./conversation-text.ts";

const encoder = new TextEncoder();
const SHARED_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const SHARED_UTF8_DECODER_KEEP_BOM = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const REPLACING_UTF8_DECODER = new TextDecoder("utf-8");
const REPLACING_UTF8_DECODER_KEEP_BOM = new TextDecoder("utf-8", { ignoreBOM: true });
export const MAX_SSE_EVENT_BYTES = 32 * 1024 * 1024;
const SSE_READ_BYTES = 64 * 1024;
const DONE_SSE_BYTES = encoder.encode("data: [DONE]\n\n");
const nativeBuffer = (globalThis as { Buffer?: { byteLength(value: string): number } }).Buffer;
export const utf8Bytes =
  nativeBuffer?.byteLength ?? ((value: string) => encoder.encode(value).byteLength);

export interface SSEEvent {
  event: string;
  data: string;
  id: string;
  wire: string;
  wireBytes?: Uint8Array;
  canonicalWire?: true;
  stray?: true;
  repaired?: true;
}

class CanonicalMessageSSEEvent implements SSEEvent {
  readonly event = "message";
  readonly id = "";
  readonly canonicalWire = true as const;
  constructor(
    readonly data: string,
    readonly wireBytes: Uint8Array,
  ) {}
  get wire(): string {
    return `data: ${this.data}\n\n`;
  }
}

class CanonicalNamedSSEEvent implements SSEEvent {
  readonly id = "";
  readonly canonicalWire = true as const;
  constructor(
    readonly event: string,
    readonly data: string,
    readonly wireBytes: Uint8Array,
  ) {}
  get wire(): string {
    return `event: ${this.event}\ndata: ${this.data}\n\n`;
  }
}

export type EventBoundary = (lines: readonly string[], next: string) => number;

export type StreamFrames = { events: SSEEvent[]; error?: ModelError };

function incompleteUtf8Length(bytes: Uint8Array): number {
  let index = bytes.length - 1;
  const limit = Math.max(0, bytes.length - 4);
  while (index > limit && (bytes[index]! & 0xc0) === 0x80) index--;
  const lead = bytes[index];
  if (lead === undefined || lead < 0xc2 || lead > 0xf4) return 0;
  const width = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  const remaining = bytes.length - index;
  return remaining < width ? remaining : 0;
}

export function hasChatToolDelta(delta: Record<string, unknown>): boolean {
  const legacy = optionalObject(delta.function_call);
  if (
    (typeof legacy.name === "string" && legacy.name.length > 0) ||
    (typeof legacy.arguments === "string" && legacy.arguments.length > 0)
  )
    return true;
  return (
    Array.isArray(delta.tool_calls) &&
    delta.tool_calls.some((raw: unknown) => {
      const call = optionalObject(raw);
      const fn = optionalObject(call.function);
      const custom = optionalObject(call.custom);
      return (
        nonempty(custom.name) ||
        nonempty(custom.input) ||
        (typeof call.id === "string" && call.id.length > 0) ||
        (typeof fn.name === "string" && fn.name.length > 0) ||
        (typeof fn.arguments === "string" && fn.arguments.length > 0)
      );
    })
  );
}

const nonempty = (value: unknown) => typeof value === "string" && value.length > 0;

export function hasChatTextDelta(delta: Record<string, unknown>): boolean {
  return (
    nonempty(delta.content) ||
    nonempty(delta.refusal) ||
    (Array.isArray(delta.content) &&
      delta.content.some((part) => nonempty(optionalObject(part).text)))
  );
}

export function hasSseSubstantiveContent(
  event: SSEEvent,
  protocol: Protocol,
  {
    includeCompletion = false,
    chatReasoningPath,
  }: { includeCompletion?: boolean; chatReasoningPath?: readonly string[] | undefined } = {},
): boolean {
  if (!event.data || event.data === "[DONE]" || event.event === "error" || event.event === "ping") {
    return false;
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(event.data);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    body = optionalObject(parsed);
  } catch {
    return false;
  }
  if (body.error || body.type === "error" || body.type === "response.failed") return false;
  const type = body.type ?? event.event;
  if (type === "ping") return false;
  if (
    includeCompletion &&
    (protocol === "messages"
      ? type === "message_stop"
      : protocol !== "chat" && hasConversationCompletion(protocol, body, type))
  ) {
    return true;
  }
  if (protocol === "chat") {
    return (
      Array.isArray(body.choices) &&
      body.choices.some((choice) => {
        const delta = optionalObject(optionalObject(choice).delta);
        const audio = optionalObject(delta.audio);
        return (
          hasChatTextDelta(delta) ||
          hasChatToolDelta(delta) ||
          nonempty(audio.data) ||
          nonempty(audio.transcript) ||
          nonempty(delta.reasoning_content) ||
          nonempty(delta.reasoning) ||
          nonempty(readChatReasoning(delta, chatReasoningPath))
        );
      })
    );
  }
  if (protocol === "messages") {
    const delta = optionalObject(body.delta);
    const block = optionalObject(body.content_block);
    return (
      (type === "content_block_delta" &&
        ((delta.type === "text_delta" && nonempty(delta.text)) ||
          (delta.type === "thinking_delta" && nonempty(delta.thinking)) ||
          (delta.type === "input_json_delta" && nonempty(delta.partial_json)))) ||
      (type === "content_block_start" &&
        ((block.type === "text" && nonempty(block.text)) ||
          (block.type === "thinking" && nonempty(block.thinking)) ||
          block.type === "tool_use"))
    );
  }
  if (protocol === "responses") {
    if (
      (type === "response.output_text.delta" ||
        type === "response.refusal.delta" ||
        type === "response.reasoning_summary_text.delta" ||
        type === "response.reasoning_text.delta" ||
        type === "response.custom_tool_call_input.delta" ||
        type === "response.code_interpreter_call_code.delta" ||
        type === "response.function_call_arguments.delta") &&
      nonempty(body.delta)
    ) {
      return true;
    }
    if (
      ((type === "response.output_text.done" ||
        type === "response.reasoning_text.done" ||
        type === "response.reasoning_summary_text.done") &&
        nonempty(body.text)) ||
      (type === "response.refusal.done" && nonempty(body.refusal))
    )
      return true;
    if (
      type === "response.content_part.added" ||
      type === "response.content_part.done" ||
      type === "response.reasoning_summary_part.added" ||
      type === "response.reasoning_summary_part.done"
    ) {
      const part = optionalObject(body.part);
      return nonempty(part.text) || nonempty(part.refusal);
    }
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      const item = optionalObject(body.item);
      return (
        item.type === "function_call" ||
        item.type === "reasoning" ||
        (Array.isArray(item.content) &&
          item.content.some((value) => {
            const part = optionalObject(value);
            return nonempty(part.text) || nonempty(part.refusal);
          }))
      );
    }
    return false;
  }
  return (
    Array.isArray(body.candidates) &&
    body.candidates.some((candidate) => {
      const parts = optionalObject(optionalObject(candidate).content).parts;
      return (
        Array.isArray(parts) &&
        parts.some((item) => {
          const part = optionalObject(item);
          const media = optionalObject(
            part.inlineData ?? part.inline_data ?? part.fileData ?? part.file_data,
          );
          return (
            nonempty(part.text) ||
            Boolean(part.functionCall || part.function_call) ||
            nonempty(media.data) ||
            nonempty(media.fileUri ?? media.file_uri)
          );
        })
      );
    })
  );
}

function readEvent(lines: readonly string[]): SSEEvent {
  const data: string[] = [];
  let event = "message";
  let id = "";
  let stray = false;
  for (const line of lines) {
    const colon = line.indexOf(":");
    const name = colon < 0 ? line : line.slice(0, colon);
    const raw = colon < 0 ? "" : line.slice(colon + 1);
    const value = raw.startsWith(" ") ? raw.slice(1) : raw;
    if (name === "data") data.push(value);
    else if (name === "event") event = value;
    else if (name === "id") {
      if (!value.includes("\0")) id = value;
    } else if (name !== "" && name !== "retry") stray = true;
  }
  return {
    event,
    id,
    data: data.join("\n"),
    wire: `${lines.join("\n")}\n\n`,
    ...(stray && { stray }),
  };
}

export class SSEParser {
  private utf8Tail: Uint8Array | undefined;
  private error: ModelError | undefined;
  private seenBytes = false;
  private buffer = "";
  private eventLines: string[] = [];
  private eventSize = 0;
  private trailingBytes = 0;
  private pendingCr = false;
  constructor(
    private maxBytes = MAX_SSE_EVENT_BYTES,
    private readonly boundary?: EventBoundary,
  ) {}

  reset(maxBytes?: number): void {
    if (maxBytes !== undefined) this.maxBytes = maxBytes;
    this.utf8Tail = undefined;
    this.error = undefined;
    this.seenBytes = false;
    this.buffer = "";
    this.eventLines.length = 0;
    this.eventSize = 0;
    this.trailingBytes = 0;
    this.pendingCr = false;
  }

  feed(chunk: Uint8Array, flush = false): SSEEvent[] {
    const { events, error } = this.read(chunk, flush);
    if (error) throw error;
    return events;
  }

  read(chunk: Uint8Array, flush = false): StreamFrames {
    if (this.error) return { events: [], error: this.error };
    if (chunk.length <= Math.max(SSE_READ_BYTES, this.maxBytes)) return this.readPart(chunk, flush);
    const events: SSEEvent[] = [];
    for (let offset = 0; offset < chunk.length; offset += SSE_READ_BYTES) {
      const end = offset + SSE_READ_BYTES;
      const part = this.readPart(chunk.subarray(offset, end), flush && end >= chunk.length);
      for (const event of part.events) events.push(event);
      if (part.error) return { events, error: part.error };
    }
    return { events };
  }

  private readPart(chunk: Uint8Array, flush: boolean): StreamFrames {
    const hadBuffered = this.buffer.length > 0;
    const combined = this.utf8Tail ? new Uint8Array(this.utf8Tail.length + chunk.length) : chunk;
    if (this.utf8Tail) {
      combined.set(this.utf8Tail);
      combined.set(chunk, this.utf8Tail.length);
    }
    const pending = flush ? 0 : incompleteUtf8Length(combined);
    const bytes = pending ? combined.subarray(0, combined.length - pending) : combined;
    this.utf8Tail = pending ? new Uint8Array(combined.subarray(-pending)) : undefined;
    const decoder = this.seenBytes ? SHARED_UTF8_DECODER_KEEP_BOM : SHARED_UTF8_DECODER;
    let invalidUtf8 = false;
    let decoded: string;
    try {
      decoded = bytes.length ? decoder.decode(bytes) : "";
    } catch {
      const replacing = this.seenBytes ? REPLACING_UTF8_DECODER_KEEP_BOM : REPLACING_UTF8_DECODER;
      decoded = replacing.decode(bytes);
      invalidUtf8 = true;
    }
    this.seenBytes ||= bytes.length > 0;
    const canSliceAscii =
      !invalidUtf8 && !hadBuffered && bytes === chunk && decoded.length === chunk.byteLength;
    if (
      hadBuffered &&
      !flush &&
      !this.pendingCr &&
      !decoded.includes("\n") &&
      !decoded.includes("\r")
    ) {
      this.buffer += decoded;
      this.trailingBytes += invalidUtf8 ? utf8Bytes(decoded) : bytes.byteLength;
      if (this.bufferedBytes > this.maxBytes) return this.fail([], "SSE event exceeds limit");
      return { events: [] };
    }
    if (decoded.length > 0) this.buffer = hadBuffered ? this.buffer + decoded : decoded;
    const buf = this.buffer;
    const len = buf.length;
    const events: SSEEvent[] = [];
    let start = 0;
    let cr = buf.indexOf("\r");
    let nl = buf.indexOf("\n");
    const hasCr = cr !== -1;
    const sliceAscii = canSliceAscii && !hasCr;
    let eventStart = -1;
    while (start < len) {
      if (nl >= 0 && nl < start) nl = buf.indexOf("\n", start);
      if (cr >= 0 && cr < start) cr = buf.indexOf("\r", start);
      const i = nl < 0 ? (cr < 0 ? len : cr) : cr < 0 ? nl : Math.min(nl, cr);
      if (!flush && (i === len || (i === cr && i + 1 === len && pending === 0))) break;
      const lineStart = start;
      const line = buf.slice(start, i);
      start = i === len ? len : i === cr && nl === cr + 1 ? i + 2 : i + 1;
      this.eventSize += sliceAscii ? start - lineStart : utf8Bytes(line) + start - i;
      if (this.eventSize > this.maxBytes) return this.fail(events, "SSE event exceeds limit");
      if (line !== "") {
        const ended = this.eventLines.length ? this.boundary?.(this.eventLines, line) : undefined;
        if (ended) {
          events.push(readEvent(this.eventLines.splice(0, ended)));
          this.eventSize = [...this.eventLines, line].reduce(
            (size, kept) => size + utf8Bytes(kept) + 1,
            0,
          );
          eventStart = -1;
        } else if (this.eventLines.length === 0) eventStart = sliceAscii ? lineStart : -1;
        this.eventLines.push(line);
        continue;
      }
      if (this.eventLines.length) {
        const lines = this.eventLines;
        const lineCount = lines.length;
        this.eventSize = 0;
        let wireBytes = eventStart >= 0 ? chunk.subarray(eventStart, start) : undefined;
        if (wireBytes && wireBytes.buffer.byteLength > Math.max(this.maxBytes, SSE_READ_BYTES))
          wireBytes = new Uint8Array(wireBytes);
        if (lineCount === 1 && lines[0]!.startsWith("data: ")) {
          const single = lines[0]!;
          lines.length = 0;
          const data = single.slice(6);
          events.push(
            wireBytes
              ? new CanonicalMessageSSEEvent(data, wireBytes)
              : { event: "message", id: "", data, wire: `${single}\n\n` },
          );
        } else if (
          lineCount === 2 &&
          lines[0]!.startsWith("event: ") &&
          lines[1]!.startsWith("data: ")
        ) {
          const first = lines[0]!;
          const second = lines[1]!;
          lines.length = 0;
          const eventName = first.slice(7);
          const data = second.slice(6);
          if (wireBytes && eventName.length > 0 && eventName !== "message") {
            events.push(new CanonicalNamedSSEEvent(eventName, data, wireBytes));
          } else {
            const ev: SSEEvent = {
              event: eventName,
              id: "",
              data,
              wire: `${first}\n${second}\n\n`,
            };
            if (wireBytes) ev.wireBytes = wireBytes;
            events.push(ev);
          }
        } else {
          const ev = readEvent(lines);
          lines.length = 0;
          if (wireBytes) ev.wireBytes = wireBytes;
          events.push(ev);
        }
        eventStart = -1;
      } else {
        this.eventSize = 0;
        eventStart = -1;
      }
    }
    this.buffer = start === 0 ? buf : start >= len ? "" : buf.slice(start);
    this.pendingCr = this.buffer.endsWith("\r");
    this.trailingBytes = this.buffer.length === 0 ? 0 : utf8Bytes(this.buffer);
    if (this.bufferedBytes > this.maxBytes) return this.fail(events, "SSE event exceeds limit");
    if (flush && this.eventLines.length) {
      if (this.incomplete) events.push(readEvent(this.eventLines));
      this.eventLines.length = 0;
      this.eventSize = 0;
    }
    return { events };
  }

  private fail(events: SSEEvent[], message: string): StreamFrames {
    this.error = new ModelError(502, "invalid_upstream", message);
    this.utf8Tail = undefined;
    this.buffer = "";
    this.eventLines = [];
    this.eventSize = 0;
    this.trailingBytes = 0;
    return { events, error: this.error };
  }
  get bufferedBytes(): number {
    return this.trailingBytes + this.eventSize + (this.utf8Tail?.length ?? 0);
  }
  get incomplete(): boolean {
    return (
      (this.buffer.length > 0 && !this.buffer.startsWith(":")) ||
      this.eventLines.some((line) => !line.startsWith(":"))
    );
  }
}

export function encodeSSE(data: unknown, event?: string): Uint8Array {
  const safeEvent = event ? event.replace(/[\r\n]/g, "") : "";
  if (!safeEvent && data === "[DONE]") return DONE_SSE_BYTES.slice();
  const payload =
    typeof data === "string"
      ? data
          .split(/\r\n|\r|\n/)
          .map((line) => `data: ${line}`)
          .join("\n")
      : `data: ${stringifyExact(data)}`;
  return encoder.encode(`${safeEvent ? `event: ${safeEvent}\n` : ""}${payload}\n\n`);
}

export const STREAM_TERMINAL_BUFFER_BYTES = MAX_SSE_EVENT_BYTES;

export function createTerminalBuffer(maxBytes = STREAM_TERMINAL_BUFFER_BYTES) {
  const frames: Uint8Array[] = [];
  let size = 0;
  return {
    push(...chunks: Uint8Array[]) {
      for (const chunk of chunks) {
        size += chunk.byteLength;
        if (size > maxBytes) {
          throw new ModelError(502, "stream_interrupted", "Upstream terminal frames exceed limit");
        }
        frames.push(chunk);
      }
    },
    get length() {
      return frames.length;
    },
    [Symbol.iterator]() {
      return frames.values();
    },
  };
}

export function isStreamEnd(event: SSEEvent): boolean {
  return event.data === "[DONE]";
}

export function extractStreamResponseId(body: Record<string, unknown> | undefined): string | null {
  if (!body) return null;
  for (const id of [
    body.id,
    body.responseId,
    optionalObject(body.message).id,
    optionalObject(body.response).id,
  ]) {
    if (typeof id === "string" && id.length > 0) return id;
  }
  return null;
}
