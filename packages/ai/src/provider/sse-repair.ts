import {
  MAX_SSE_EVENT_BYTES,
  SSEParser,
  type SSEEvent,
  type StreamFrames,
} from "../protocol/wire/sse.ts";
import { isPlainObject } from "../values/errors.ts";

const jsonString = /"(?:[^"\\]|\\[^])*"/g;
const controlCharacter = /\p{Cc}/gu;
const anyControlCharacter = /\p{Cc}/u;

function parsesAsObject(source: string): boolean {
  try {
    return isPlainObject(JSON.parse(source));
  } catch {
    return false;
  }
}

function escapeControls(source: string): string {
  return source.replace(jsonString, (literal) =>
    literal.replace(controlCharacter, (character) => JSON.stringify(character).slice(1, -1)),
  );
}

function readableObject(source: string): string | undefined {
  if (!source.startsWith("{") || !source.trimEnd().endsWith("}")) return undefined;
  if (parsesAsObject(source)) return source;
  const escaped = escapeControls(source);
  return escaped !== source && parsesAsObject(escaped) ? escaped : undefined;
}

function dataValue(line: string): string | undefined {
  if (!line.startsWith("data:")) return undefined;
  return line.slice(line.charCodeAt(5) === 32 ? 6 : 5);
}

function payloadLine(line: string): string | undefined {
  return dataValue(line) ?? (line.startsWith("{") ? line : undefined);
}

function endOfCompleteEvent(lines: readonly string[], next: string): number {
  if (payloadLine(next) === undefined) return 0;
  const first = lines.findIndex((line) => payloadLine(line) !== undefined);
  if (first < 0) return 0;
  const payload = payloadLine(lines[first]!)!;
  return payload === "[DONE]" || readableObject(payload) !== undefined ? first + 1 : 0;
}

function strayPayload(event: SSEEvent): string {
  const lines = event.wire.slice(0, -2).split("\n");
  const first = lines.findIndex((line) => payloadLine(line) !== undefined);
  return lines
    .slice(Math.max(first, 0))
    .map((line, index) => (index === 0 ? payloadLine(line) : dataValue(line)) ?? line)
    .join("\n");
}

function isWhole({ data, stray }: SSEEvent): boolean {
  if (stray) return false;
  if (!data.startsWith("{")) return true;
  return data.endsWith("}") && !anyControlCharacter.test(data);
}

function repaired({ event, id }: SSEEvent, source: string): SSEEvent {
  const data = source.replace(/\n/g, " ");
  return {
    event,
    id,
    data,
    wire: `${event === "message" ? "" : `event: ${event}\n`}${id ? `id: ${id}\n` : ""}data: ${data}\n\n`,
    repaired: true,
  };
}

export class RepairingSseDecoder {
  private readonly parser: SSEParser;
  private fragment: { event: SSEEvent; payload: string } | undefined;

  constructor(private readonly maxBytes = MAX_SSE_EVENT_BYTES) {
    this.parser = new SSEParser(maxBytes, endOfCompleteEvent);
  }

  get incomplete(): boolean {
    return this.fragment !== undefined || this.parser.incomplete;
  }

  feed(chunk: Uint8Array, final = false): SSEEvent[] {
    const { events, error } = this.read(chunk, final);
    if (error) throw error;
    return events;
  }

  read(chunk: Uint8Array, final = false): StreamFrames {
    const { events: received, error } = this.parser.read(chunk, final);
    const events: SSEEvent[] = [];
    for (const event of received) {
      if (!this.fragment && isWhole(event)) events.push(event);
      else this.accept(event, events);
    }
    if (final || error) this.release(events);
    return error ? { events, error } : { events };
  }

  private accept(event: SSEEvent, events: SSEEvent[]): void {
    if (!event.data && !event.stray) {
      events.push(event);
      return;
    }
    const payload = event.stray ? strayPayload(event) : event.data;
    if (this.fragment && this.join(event, payload, events)) return;
    if (!payload.startsWith("{")) {
      events.push(event);
      return;
    }
    const readable = readableObject(payload);
    if (readable === undefined) this.fragment = { event, payload };
    else events.push(readable === event.data ? event : repaired(event, readable));
  }

  private join(event: SSEEvent, payload: string, events: SSEEvent[]): boolean {
    const { event: opening, payload: start } = this.fragment!;
    const joined = `${start}${event.stray ? "\n\n" : ""}${payload}`;
    const readable = readableObject(joined);
    if (readable !== undefined) {
      this.fragment = undefined;
      events.push(repaired(opening, readable));
      return true;
    }
    if (payload === "[DONE]" || payload.startsWith("{") || joined.length > this.maxBytes) {
      this.release(events);
      return false;
    }
    this.fragment = { event: opening, payload: joined };
    return true;
  }

  private release(events: SSEEvent[]): void {
    if (this.fragment) events.push(this.fragment.event);
    this.fragment = undefined;
  }
}
