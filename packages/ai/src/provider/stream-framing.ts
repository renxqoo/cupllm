import { ModelError } from "../values/errors.ts";
import type { StreamFraming } from "./config.ts";
import { MAX_SSE_EVENT_BYTES, type SSEEvent, type StreamFrames } from "../protocol/wire/sse.ts";
import { RepairingSseDecoder } from "./sse-repair.ts";

const decoder = new TextDecoder("utf-8");
const base64Pattern = /^[A-Za-z0-9+/]*={0,2}$/;
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});

function eventCrc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 255]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function parseEventStreamHeaders(bytes: Uint8Array): Map<string, string> {
  const headers = new Map<string, string>();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  while (pos < bytes.byteLength) {
    const nameLen = bytes[pos++]!;
    if (nameLen === 0 || pos + nameLen + 1 > bytes.byteLength) {
      throw new Error("Invalid Bedrock event stream header");
    }
    const name = decoder.decode(bytes.subarray(pos, pos + nameLen));
    pos += nameLen;
    const type = bytes[pos++]!;
    switch (type) {
      case 0:
      case 1:
        break;
      case 2:
        pos += 1;
        break;
      case 3:
        pos += 2;
        break;
      case 4:
        pos += 4;
        break;
      case 5:
      case 8:
        pos += 8;
        break;
      case 9:
        pos += 16;
        break;
      case 6:
      case 7: {
        if (pos + 2 > bytes.byteLength) throw new Error("Invalid Bedrock event stream header");
        const valLen = view.getUint16(pos, false);
        pos += 2;
        if (pos + valLen > bytes.byteLength) throw new Error("Invalid Bedrock event stream header");
        if (type === 7) headers.set(name, decoder.decode(bytes.subarray(pos, pos + valLen)));
        pos += valLen;
        break;
      }
      default:
        throw new Error("Invalid Bedrock event stream header");
    }
    if (pos > bytes.byteLength) throw new Error("Invalid Bedrock event stream header");
  }
  return headers;
}

function formatSseEvent(eventType: string, data: string): SSEEvent {
  if (/[\r\n\0]/.test(eventType)) {
    throw new Error("Invalid Bedrock event name");
  }
  return {
    event: eventType,
    data,
    id: "",
    wire: `event: ${eventType}\ndata: ${data.replace(/\r\n?|\n/g, "\ndata: ")}\n\n`,
  };
}

class BedrockEventStreamDecoder {
  private chunks: Uint8Array[] = [];
  private bufferedLength = 0;
  private error: ModelError | undefined;

  get incomplete(): boolean {
    return this.bufferedLength > 0;
  }

  feed(chunk: Uint8Array): SSEEvent[] {
    const { events, error } = this.read(chunk);
    if (error) throw error;
    return events;
  }

  private compact(): Uint8Array {
    if (this.chunks.length === 0) return new Uint8Array(0);
    if (this.chunks.length === 1) return this.chunks[0]!;
    const merged = new Uint8Array(this.bufferedLength);
    let pos = 0;
    for (let i = 0; i < this.chunks.length; i++) {
      const part = this.chunks[i]!;
      merged.set(part, pos);
      pos += part.length;
    }
    this.chunks = [merged];
    return merged;
  }

  read(chunk: Uint8Array): StreamFrames {
    if (this.error) return { events: [], error: this.error };
    if (chunk.length === 0) return { events: [] };
    this.chunks.push(chunk);
    this.bufferedLength += chunk.length;
    if (this.bufferedLength < 12) return { events: [] };

    const head = this.chunks[0]!;
    if (head.length >= 12) {
      const headView = new DataView(head.buffer, head.byteOffset, 12);
      const nextTotalLen = headView.getUint32(0, false);
      const nextHeadersLen = headView.getUint32(4, false);
      if (
        nextTotalLen < 16 ||
        nextTotalLen > MAX_SSE_EVENT_BYTES ||
        nextHeadersLen > nextTotalLen - 16
      ) {
        return this.fail([], "Invalid Bedrock event stream frame");
      }
      if (this.bufferedLength < nextTotalLen) return { events: [] };
    }

    const merged = this.compact();
    let offset = 0;
    const events: SSEEvent[] = [];

    while (merged.length - offset >= 12) {
      const view = new DataView(merged.buffer, merged.byteOffset + offset, merged.length - offset);
      const totalLen = view.getUint32(0, false);
      const headersLen = view.getUint32(4, false);
      if (totalLen < 16 || totalLen > MAX_SSE_EVENT_BYTES || headersLen > totalLen - 16) {
        return this.fail(events, "Invalid Bedrock event stream frame");
      }
      if (eventCrc32(merged.subarray(offset, offset + 8)) !== view.getUint32(8, false)) {
        return this.fail(events, "Invalid Bedrock event stream prelude checksum");
      }
      if (merged.length - offset < totalLen) break;
      const headersStart = offset + 12;
      const payloadStart = headersStart + headersLen;
      const payloadEnd = offset + totalLen - 4;
      if (eventCrc32(merged.subarray(offset, payloadEnd)) !== view.getUint32(totalLen - 4, false)) {
        return this.fail(events, "Invalid Bedrock event stream message checksum");
      }
      const headerBytes = merged.subarray(headersStart, payloadStart);
      const payloadBytes = merged.subarray(payloadStart, payloadEnd);
      offset += totalLen;
      let headers: Map<string, string> | null;
      try {
        headers = headersLen > 0 ? parseEventStreamHeaders(headerBytes) : null;
      } catch {
        return this.fail(events, "Invalid Bedrock event stream headers");
      }
      const messageType = headers?.get(":message-type");
      const payloadText = decoder.decode(payloadBytes);
      if (messageType === "exception" || messageType === "error") {
        let parsedError: Record<string, unknown> = {};
        if (payloadText) {
          try {
            const parsed: unknown = JSON.parse(payloadText);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedError = parsed as Record<string, unknown>;
            }
          } catch {}
        }
        const errorType =
          headers?.get(":exception-type") ?? headers?.get(":error-code") ?? "bedrock_exception";
        const message =
          typeof parsedError.message === "string"
            ? parsedError.message
            : (headers?.get(":error-message") ??
              (payloadText.trim() || "Bedrock stream exception"));
        events.push(
          formatSseEvent(
            "error",
            JSON.stringify({
              type: "error",
              error: { ...parsedError, type: errorType, message },
            }),
          ),
        );
        continue;
      }
      let wrapper: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(payloadText);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return this.fail(events, "Invalid Bedrock event stream payload");
        }
        wrapper = parsed as Record<string, unknown>;
      } catch {
        return this.fail(events, "Invalid Bedrock event stream payload");
      }
      if (typeof wrapper.bytes === "string") {
        if (wrapper.bytes.length % 4 !== 0 || !base64Pattern.test(wrapper.bytes)) {
          return this.fail(events, "Invalid Bedrock base64 payload");
        }
        let decoded: string;
        let parsed: { type?: string };
        try {
          decoded = decoder.decode(Buffer.from(wrapper.bytes, "base64"));
          const raw: unknown = JSON.parse(decoded);
          if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
            return this.fail(events, "Invalid Bedrock inner event payload");
          }
          parsed = raw as { type?: string };
        } catch {
          return this.fail(events, "Invalid Bedrock inner event payload");
        }
        const eventType = typeof parsed.type === "string" ? parsed.type : "message";
        events.push(formatSseEvent(eventType, decoded));
      } else {
        events.push(
          formatSseEvent(
            "error",
            JSON.stringify({
              type: "error",
              error: wrapper,
            }),
          ),
        );
      }
    }

    if (offset > 0) {
      const remaining = merged.slice(offset);
      this.chunks = remaining.length > 0 ? [remaining] : [];
      this.bufferedLength = remaining.length;
    }
    return { events };
  }

  private fail(events: SSEEvent[], message: string): StreamFrames {
    this.error = new ModelError(502, "invalid_upstream", message);
    this.chunks = [];
    this.bufferedLength = 0;
    return { events, error: this.error };
  }
}

type StreamDecoder = {
  readonly incomplete: boolean;
  feed(chunk: Uint8Array, final?: boolean): SSEEvent[];
  read(chunk: Uint8Array, final?: boolean): StreamFrames;
};

export type ProviderStreamFraming = {
  readonly accept: string;
  readonly binary: boolean;
  createDecoder(): StreamDecoder;
};

const streamFramings: Record<StreamFraming, ProviderStreamFraming> = {
  sse: {
    accept: "text/event-stream",
    binary: false,
    createDecoder: () => new RepairingSseDecoder(MAX_SSE_EVENT_BYTES),
  },
  bedrock_eventstream: {
    accept: "application/vnd.amazon.eventstream",
    binary: true,
    createDecoder: () => new BedrockEventStreamDecoder(),
  },
};

export function getProviderStreamFraming(framing: StreamFraming = "sse"): ProviderStreamFraming {
  return streamFramings[framing];
}
