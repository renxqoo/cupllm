import type { Adaptations } from "../ir/adaptations.ts";
import { type ThinkingDisplay } from "../ir/request.ts";
import { readUpstreamRefusal } from "../shared/output-parts.ts";
import { readOpenAILogprobs } from "../shared/logprobs.ts";
import type { GeneratedFile } from "../ir/output-details.ts";
import { type StreamDelta } from "../ir/stream.ts";
import { isFileCitation, readFileCitation } from "../shared/generated-files.ts";
import {
  citationBytes,
  offsetCitation,
  readUrlCitation,
  type UrlCitation,
} from "../shared/citations.ts";
import { readResponseText, readUnknownText } from "../wire/conversation-text.ts";
import { ModelError, optionalObject, text } from "../../values/errors.ts";

const maxResponsesContentLanes = 4096;
const HASH_INIT_1 = 0x811c9dc5 | 0;
const HASH_INIT_2 = 0x9e3779b1 | 0;
const HASH_PRIME_1 = 0x01000193;
const HASH_PRIME_2 = 0x85ebca6b;

export function readIndex(value: unknown): number {
  const index = Number(value ?? 0);
  return Number.isSafeInteger(index) && index >= 0 ? index : 0;
}

type TextHashState = {
  length: number;
  hashed: boolean;
  h1: number;
  h2: number;
};

type TextSpan = { offset: number; length: number };
type ResponseLane = TextHashState & {
  output: number;
  content: number;
  codePoints: number;
  endsWithHighSurrogate: boolean;
  spans: TextSpan[];
  refusal: string;
  citations: Map<number, UrlCitation>;
};

type ReasoningKind = "reasoning_summary" | "reasoning";
type ReasoningPart = TextHashState;
type ReasoningLane = { kind: ReasoningKind; parts: Map<number, ReasoningPart> };
type OnResponsesContent = (
  delta: StreamDelta,
  part: number,
  kind?: ReasoningKind,
  render?: boolean,
) => void;

function updateTextHash(state: TextHashState, value: string): void {
  let h1 = state.h1;
  let h2 = state.h2;
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, HASH_PRIME_1);
    h1 ^= h1 >>> 16;
    h2 = Math.imul((h2 + c + 1) ^ (h2 >>> 13), HASH_PRIME_2);
  }
  state.h1 = h1 | 0;
  state.h2 = h2 | 0;
  state.hashed = true;
  state.length += len;
}

function continues(value: string, seen: TextHashState): boolean {
  if (!seen.hashed || value.length < seen.length) return false;
  let h1 = HASH_INIT_1;
  let h2 = HASH_INIT_2;
  const end = seen.length;
  for (let i = 0; i < end; i++) {
    const c = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, HASH_PRIME_1);
    h1 ^= h1 >>> 16;
    h2 = Math.imul((h2 + c + 1) ^ (h2 >>> 13), HASH_PRIME_2);
  }
  return (h1 | 0) === seen.h1 && (h2 | 0) === seen.h2;
}

export class ResponsesStreamContent {
  private readonly lanes = new Map<string, ResponseLane>();
  private lastLaneOutput = -1;
  private lastLaneContent = -1;
  private lastLane: ResponseLane | undefined;
  private readonly reasoningLanes = new Map<number, ReasoningLane>();
  private reasoningPartCount = 0;
  private cursor = 0;
  private retainedBytes = 0;
  private readonly files = new Map<string, GeneratedFile>();

  constructor(
    private readonly maxBytes: number,
    private readonly converting: boolean,
    private readonly adaptations: Adaptations,
    private readonly thinkingDisplay?: ThinkingDisplay,
  ) {}

  private retain(bytes: number): void {
    this.retainedBytes += bytes;
    if (this.retainedBytes > this.maxBytes)
      throw new ModelError(502, "conversion_limit", "Responses content metadata exceeds limit");
  }

  private lane(output: number, content: number): ResponseLane {
    if (
      this.lastLane !== undefined &&
      this.lastLaneOutput === output &&
      this.lastLaneContent === content
    ) {
      return this.lastLane;
    }
    const key = `${output}:${content}`;
    const existing = this.lanes.get(key);
    if (existing) {
      this.lastLaneOutput = output;
      this.lastLaneContent = content;
      this.lastLane = existing;
      return existing;
    }
    if (this.lanes.size >= maxResponsesContentLanes)
      throw new ModelError(502, "conversion_limit", "Responses content metadata exceeds limit");
    const lane: ResponseLane = {
      output,
      content,
      length: 0,
      hashed: false,
      h1: HASH_INIT_1,
      h2: HASH_INIT_2,
      codePoints: 0,
      endsWithHighSurrogate: false,
      spans: [],
      refusal: "",
      citations: new Map(),
    };
    this.lanes.set(key, lane);
    this.lastLaneOutput = output;
    this.lastLaneContent = content;
    this.lastLane = lane;
    return lane;
  }

  private observeText(output: number, content: number, text: string): void {
    if (!text) return;
    const lane = this.lane(output, content);
    updateTextHash(lane, text);
    if (this.converting) {
      const previous = lane.spans.at(-1);
      const continuation =
        lane.endsWithHighSurrogate &&
        (text.charCodeAt(0) & 0xfc00) === 0xdc00 &&
        previous !== undefined &&
        previous.offset + previous.length === this.cursor;
      let length = continuation ? -1 : 0;
      for (const _ of text) length++;
      if (previous && previous.offset + previous.length === this.cursor) previous.length += length;
      else {
        if (previous) this.retain(24);
        lane.spans.push({ offset: this.cursor, length });
      }
      lane.codePoints += length;
      this.cursor += length;
      lane.endsWithHighSurrogate = (text.charCodeAt(text.length - 1) & 0xfc00) === 0xd800;
    }
  }

  consume(
    type: string,
    body: Record<string, unknown>,
    output: number,
    onContent: OnResponsesContent,
  ): void {
    const content = readIndex(body.content_index);
    if (type === "response.output_text.delta") {
      const value = readResponseText(body.delta, this.adaptations);
      if (value) {
        this.observeText(output, content, value);
        const logprobs = this.converting
          ? readOpenAILogprobs(body.logprobs, this.adaptations)
          : undefined;
        onContent(
          { type: "text", index: output, text: value, ...(logprobs ? { logprobs } : {}) },
          content,
        );
      }
    } else if (type === "response.output_text.done")
      this.textSnapshot(output, content, body.text, onContent);
    else if (type === "response.refusal.delta")
      this.refusal(output, content, body.delta, false, onContent);
    else if (type === "response.refusal.done")
      this.refusal(output, content, body.refusal, true, onContent);
    else if (type === "response.output_text.annotation.added")
      this.citation(output, content, readIndex(body.annotation_index), body.annotation);
    else if (type === "response.content_part.added" || type === "response.content_part.done") {
      const part = optionalObject(body.part);
      if (part.type === "reasoning_text")
        this.reasoningPartSnapshot(output, content, "reasoning", part.text, onContent);
      else this.part(part, output, content, onContent);
    } else if (
      type === "response.reasoning_text.delta" ||
      type === "response.reasoning_summary_text.delta"
    ) {
      const kind = type === "response.reasoning_text.delta" ? "reasoning" : "reasoning_summary";
      const part = kind === "reasoning" ? content : readIndex(body.summary_index);
      const value = text(body.delta);
      if (value) {
        const render = this.observeReasoning(output, part, kind, value);
        onContent({ type: "reasoning", index: output, text: value }, part, kind, render);
      }
    } else if (type === "response.reasoning_text.done")
      this.reasoningPartSnapshot(output, content, "reasoning", body.text, onContent);
    else if (
      type === "response.reasoning_summary_text.done" ||
      type === "response.reasoning_summary_part.added" ||
      type === "response.reasoning_summary_part.done"
    )
      this.reasoningPartSnapshot(
        output,
        readIndex(body.summary_index),
        "reasoning_summary",
        type === "response.reasoning_summary_text.done"
          ? body.text
          : optionalObject(body.part).text,
        onContent,
      );
  }

  private observeReasoning(output: number, part: number, kind: ReasoningKind, value: string) {
    if (kind === "reasoning" && this.thinkingDisplay === "summarized") return false;
    let lane = this.reasoningLanes.get(output);
    if (lane && lane.kind !== kind) return false;
    if (!lane) {
      lane = { kind, parts: new Map() };
      this.reasoningLanes.set(output, lane);
    }
    let current = lane.parts.get(part);
    if (!current) {
      if (++this.reasoningPartCount > maxResponsesContentLanes)
        throw new ModelError(502, "conversion_limit", "Responses reasoning metadata exceeds limit");
      current = { length: 0, hashed: false, h1: HASH_INIT_1, h2: HASH_INIT_2 };
      lane.parts.set(part, current);
    }
    updateTextHash(current, value);
    return true;
  }

  private reasoningPartSnapshot(
    output: number,
    index: number,
    kind: ReasoningKind,
    value: unknown,
    onContent: OnResponsesContent,
  ): void {
    if (typeof value !== "string") return;
    const lane = this.reasoningLanes.get(output);
    if (lane && lane.kind !== kind) return;
    const previous = lane?.parts.get(index);
    const length = previous?.length ?? 0;
    if (previous && !continues(value, previous)) {
      this.adaptations.add("final_snapshot");
      return;
    }
    const suffix = value.slice(length);
    if (suffix && this.observeReasoning(output, index, kind, suffix))
      onContent({ type: "reasoning", index: output, text: suffix }, index, kind);
  }

  reasoningSnapshot(
    output: number,
    item: Record<string, unknown>,
    onContent: OnResponsesContent,
  ): void {
    const lane = this.reasoningLanes.get(output);
    const summary = Array.isArray(item.summary) ? item.summary : undefined;
    const kind = lane?.kind ?? (summary?.length ? "reasoning_summary" : "reasoning");
    const parts = kind === "reasoning_summary" ? summary : item.content;
    if (Array.isArray(parts))
      parts.forEach((part, index) =>
        this.reasoningPartSnapshot(output, index, kind, optionalObject(part).text, onContent),
      );
  }

  generatedFiles(): GeneratedFile[] {
    return [...this.files.values()];
  }

  citations(): UrlCitation[] {
    const citations: UrlCitation[] = [];
    for (const lane of this.lanes.values()) {
      for (const citation of lane.citations.values()) {
        const { start_index: start, end_index: end } = offsetCitation(citation, 0, lane.codePoints);
        let preceding = 0;
        const span = lane.spans.find(({ length }) => {
          if (start < preceding + length) return true;
          preceding += length;
          return false;
        });
        const limit = span ? preceding + span.length : lane.codePoints;
        if (end > limit) this.adaptations.add("citation");
        const offset = span
          ? span.offset - preceding
          : (lane.spans.at(-1)?.offset ?? 0) + (lane.spans.at(-1)?.length ?? 0) - lane.codePoints;
        citations.push(offsetCitation(citation, offset, limit));
      }
    }
    return citations.sort((a, b) => a.start_index - b.start_index);
  }

  private citation(output: number, content: number, index: number, raw: unknown): void {
    if (!this.converting) return;
    if (isFileCitation(raw)) {
      const file = readFileCitation(raw, this.adaptations);
      if (!file) return;
      if (!this.files.has(file.id))
        this.retain(file.id.length + file.container.length + Buffer.byteLength(file.name) + 64);
      this.files.set(file.id, file);
      return;
    }
    const lane = this.lane(output, content);
    const citation = readUrlCitation(raw, this.adaptations);
    if (!citation) return;
    const previous = lane.citations.get(index);
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(citation)) this.adaptations.add("citation");
      return;
    }
    this.retain(citationBytes(citation));
    lane.citations.set(index, citation);
  }

  private refusal(
    output: number,
    content: number,
    raw: unknown,
    snapshot: boolean,
    onContent: OnResponsesContent,
  ): void {
    const value = readUpstreamRefusal(raw, this.adaptations);
    if (!value && !snapshot) return;
    const lane = this.lane(output, content);
    if (snapshot && !value.startsWith(lane.refusal)) {
      this.adaptations.add("final_snapshot");
      return;
    }
    const suffix = snapshot ? value.slice(lane.refusal.length) : value;
    if (!suffix) return;
    this.retain(Buffer.byteLength(suffix));
    lane.refusal += suffix;
    onContent({ type: "refusal", index: output, text: suffix }, content);
  }

  private textSnapshot(
    output: number,
    content: number,
    value: unknown,
    onContent: OnResponsesContent,
  ): void {
    if (typeof value !== "string") {
      readResponseText(value, this.adaptations);
      return;
    }
    const lane = value ? this.lane(output, content) : this.lanes.get(`${output}:${content}`);
    if (!lane) return;
    const start = lane.length;
    if (lane.hashed && !continues(value, lane)) {
      this.adaptations.add("final_snapshot");
      return;
    }
    const suffix = value.slice(start);
    if (!suffix) return;
    this.observeText(output, content, suffix);
    onContent({ type: "text", index: output, text: suffix }, content);
  }

  private part(
    part: Record<string, unknown>,
    output: number,
    content: number,
    onContent: OnResponsesContent,
  ): void {
    if (part.type === "refusal") {
      this.refusal(output, content, part.refusal, true, onContent);
    } else if (part.type === "output_text") {
      this.textSnapshot(output, content, part.text, onContent);
      if (!this.converting) return;
      if (part.annotations !== undefined && !Array.isArray(part.annotations))
        this.adaptations.add("citation");
      if (Array.isArray(part.annotations))
        part.annotations.forEach((citation, index) =>
          this.citation(output, content, index, citation),
        );
    } else if (this.converting)
      this.textSnapshot(output, content, readUnknownText(part, this.adaptations), onContent);
  }

  private streamedOutput(output: number, content: number, value: string): number {
    if (!value || this.lanes.has(`${output}:${content}`)) return output;
    const streamed = [...this.lanes.values()].find(
      (lane) => lane.content === content && continues(value, lane),
    );
    return streamed?.output ?? output;
  }

  private streamedReasoning(output: number, item: Record<string, unknown>): number {
    if (this.reasoningLanes.has(output)) return output;
    for (const [streamed, { kind, parts }] of this.reasoningLanes) {
      const final = kind === "reasoning_summary" ? item.summary : item.content;
      const first = parts.get(0);
      const value = Array.isArray(final) ? text(optionalObject(final[0]).text) : "";
      if (first && continues(value, first)) return streamed;
    }
    return output;
  }

  finalReasoning(
    item: Record<string, unknown>,
    output: number,
    onContent: OnResponsesContent,
  ): void {
    this.reasoningSnapshot(this.streamedReasoning(output, item), item, onContent);
  }

  finalMessage(item: Record<string, unknown>, output: number, onContent: OnResponsesContent): void {
    const [first] = Array.isArray(item.content) ? item.content : [];
    this.message(item, this.streamedOutput(output, 0, text(optionalObject(first).text)), onContent);
  }

  message(item: Record<string, unknown>, output: number, onContent: OnResponsesContent): void {
    if (!Array.isArray(item.content)) {
      this.adaptations.add("unknown_content");
      return;
    }
    item.content.forEach((part, content) =>
      this.part(optionalObject(part), output, content, onContent),
    );
  }
}
