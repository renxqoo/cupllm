import {
  MAX_SSE_EVENT_BYTES,
  SSEParser,
  utf8Bytes,
  type SSEEvent,
  type StreamFrames,
} from "../protocol/wire/sse.ts";
import { isPlainObject } from "../values/errors.ts";

const jsonString = /"(?:[^"\\]|\\[^])*"/g;
const controlCharacter = /\p{Cc}/gu;
const objectPrefix = /^\s*\{\s*(?:["}]|$)/;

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
  if (!source.trimStart().startsWith("{") || !source.trimEnd().endsWith("}")) return undefined;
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

function isPayloadLine(line: string): boolean {
  return line.startsWith("data:") || line.charCodeAt(0) === 123;
}

function endOfCompleteEvent(lines: readonly string[], next: string): number {
  if (!isPayloadLine(next)) return 0;
  let first = -1;
  for (let i = 0; i < lines.length; i++) {
    if (isPayloadLine(lines[i]!)) {
      first = i;
      break;
    }
  }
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
  const len = data.length;
  if (len === 0 || data.charCodeAt(0) !== 123) return !objectPrefix.test(data);
  if (len < 2 || data.charCodeAt(len - 1) !== 125) return false;
  let depth = 0;
  let bracketDepth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < len; i++) {
    const c = data.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return false;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (c === 92) {
        escaped = true;
      } else if (c === 34) {
        inString = false;
      }
      continue;
    }
    if (c === 34) {
      inString = true;
    } else if (c === 123) {
      depth += 1;
    } else if (c === 125) {
      depth -= 1;
      if (depth < 0) return false;
      if (depth === 0 && i !== len - 1) return false;
    } else if (c === 91) {
      bracketDepth += 1;
    } else if (c === 93) {
      bracketDepth -= 1;
      if (bracketDepth < 0) return false;
    }
  }
  return !inString && depth === 0 && bracketDepth === 0;
}

function repaired(original: SSEEvent, source: string, limit: number): SSEEvent {
  const { event, id } = original;
  const data = source.replace(/\n/g, " ");
  const wire = `${event === "message" ? "" : `event: ${event}\n`}${id ? `id: ${id}\n` : ""}data: ${data}\n\n`;
  if (utf8Bytes(wire) > limit) return original;
  return {
    event,
    id,
    data,
    wire,
    repaired: true,
  };
}

export class RepairingSseDecoder {
  private readonly parser: SSEParser;
  private fragment:
    | {
        event: SSEEvent;
        payload: string;
        bytes: number;
        alternate?: { event: SSEEvent; offset: number };
      }
    | undefined;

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
    if (!this.fragment) {
      let allWhole = true;
      for (let i = 0; i < received.length; i++) {
        if (!isWhole(received[i]!)) {
          allWhole = false;
          break;
        }
      }
      if (allWhole) {
        return error ? { events: received, error } : { events: received };
      }
    }
    const events: SSEEvent[] = [];
    for (let i = 0; i < received.length; i++) {
      const event = received[i]!;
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
    if (!objectPrefix.test(payload)) {
      events.push(event);
      return;
    }
    const readable = readableObject(payload);
    if (readable === undefined) this.fragment = { event, payload, bytes: utf8Bytes(payload) };
    else events.push(readable === event.data ? event : repaired(event, readable, this.maxBytes));
  }

  private join(event: SSEEvent, payload: string, events: SSEEvent[]): boolean {
    let fragment = this.fragment!;
    const startsObject = objectPrefix.test(payload);
    if (
      payload === "[DONE]" ||
      (startsObject &&
        (readableObject(payload) !== undefined ||
          (fragment.alternate &&
            readableObject(fragment.payload.slice(fragment.alternate.offset)) !== undefined)))
    ) {
      this.release(events);
      return false;
    }
    const gap = event.stray ? "\n\n" : "";
    const added = gap.length + utf8Bytes(payload);
    if (fragment.bytes + added > this.maxBytes && fragment.alternate) {
      events.push(fragment.event);
      const { event: next, offset } = fragment.alternate;
      const rest = fragment.payload.slice(offset);
      fragment = this.fragment = { event: next, payload: rest, bytes: utf8Bytes(rest) };
    }
    if (fragment.bytes + added > this.maxBytes) {
      this.release(events);
      return false;
    }
    const joined = `${fragment.payload}${gap}${payload}`;
    const readable = readableObject(joined);
    if (readable !== undefined) {
      this.fragment = undefined;
      events.push(repaired(fragment.event, readable, this.maxBytes));
      return true;
    }
    if (!fragment.alternate && startsObject)
      fragment.alternate = { event, offset: fragment.payload.length + gap.length };
    fragment.payload = joined;
    fragment.bytes += added;
    return true;
  }

  private release(events: SSEEvent[]): void {
    if (!this.fragment) return;
    const { event, payload, alternate } = this.fragment;
    this.fragment = undefined;
    events.push(event);
    if (!alternate) return;
    const readable = readableObject(payload.slice(alternate.offset));
    if (readable !== undefined) events.push(repaired(alternate.event, readable, this.maxBytes));
  }
}
