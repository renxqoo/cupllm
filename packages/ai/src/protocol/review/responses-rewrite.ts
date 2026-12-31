import { isPlainObject } from "../../values/errors.ts";
import { mapResponsesCitationTitles } from "../responses/citations.ts";
import { isResponsesTerminalEvent } from "../wire/finish.ts";
import { copyExact, parseProviderJson } from "../wire/json.ts";
import {
  MAX_SSE_EVENT_BYTES,
  SSEParser,
  STREAM_TERMINAL_BUFFER_BYTES,
  encodeSSE,
  type SSEEvent,
} from "../wire/sse.ts";
import type { TextReviewDecision, TextReviewSession } from "./lane-buffer.ts";
import { appendNoticeMessage, withoutTokenScores } from "./response.ts";

const toolInputDeltas = new Set([
  "response.function_call_arguments.delta",
  "response.custom_tool_call_input.delta",
  "response.code_interpreter_call_code.delta",
]);

export const annotationAdded = "response.output_text.annotation.added";
export const outputText = "response.output_text.delta";
export const refusalText = "response.refusal.delta";
export const summaryText = "response.reasoning_summary_text.delta";
export const reasoningText = "response.reasoning_text.delta";

export const doneTexts: Readonly<Record<string, string>> = {
  "response.output_text.done": outputText,
  "response.refusal.done": refusalText,
  "response.reasoning_summary_text.done": summaryText,
  "response.reasoning_text.done": reasoningText,
};

const partTexts: Readonly<Record<string, string>> = {
  refusal: refusalText,
  summary_text: summaryText,
  reasoning_text: reasoningText,
};

export const summaryPartDone = "response.reasoning_summary_part.done";
export const itemDone = "response.output_item.done";

export type ObjectValue = Record<string, unknown>;
export type ParsedFrame = { frame: SSEEvent; body: ObjectValue; kind: string };
export type SnapshotText = { output: number; content: number; kind: string; text: string };
export type PendingResponsesKind = "completion" | "approved" | "passthrough";
export type PendingResponsesFrame = {
  chunk: Uint8Array;
  kind: PendingResponsesKind;
  parsed?: ParsedFrame | null;
};

export type ResponsesLane<D extends TextReviewDecision> = {
  output: number;
  content: number;
  session: TextReviewSession<D>;
  item: ParsedFrame;
  text: string;
  source: string;
  trailing?: ParsedFrame;
  result?: D;
};

export function partText(part: unknown): string {
  return (isPlainObject(part) && partTexts[String(part.type)]) || outputText;
}

export function completesFrame({ kind }: ParsedFrame): boolean {
  return (
    Object.hasOwn(doneTexts, kind) ||
    kind === summaryPartDone ||
    kind === "response.content_part.done" ||
    kind === itemDone ||
    isResponsesTerminalEvent(kind)
  );
}

export function contentIndex({ kind, body }: ParsedFrame): number {
  return Number(
    (kind.includes("reasoning_summary") ? body.summary_index : body.content_index) ?? 0,
  );
}

export function parseFrame(
  chunk: Uint8Array,
  maxBytes?: number,
  parser?: SSEParser,
): ParsedFrame | undefined {
  let frame: SSEEvent | undefined;
  if (parser) {
    parser.reset(maxBytes ?? MAX_SSE_EVENT_BYTES);
    frame = parser.feed(chunk, true)[0];
  } else {
    frame = new SSEParser(maxBytes).feed(chunk, true)[0];
  }
  if (!frame?.data || frame.data === "[DONE]") return undefined;
  const body = parseProviderJson(frame.data);
  return isPlainObject(body) ? { frame, body, kind: String(body.type ?? frame.event) } : undefined;
}

export function resolvePendingFrame(
  entry: PendingResponsesFrame,
  parser: SSEParser,
  maxBytes?: number,
): ParsedFrame | undefined {
  if (entry.parsed !== undefined) return entry.parsed ?? undefined;
  const parsed = parseFrame(entry.chunk, maxBytes, parser);
  entry.parsed = parsed ?? null;
  return parsed;
}

export function address(output: number, content: number, kind: string): string {
  return `${output}/${content}/${kind}`;
}

export function encodeFrame(parsed: ParsedFrame, body: ObjectValue): Uint8Array {
  const { event } = parsed.frame;
  return encodeSSE(body, event === "message" ? undefined : event);
}

export function annotationAddress(parsed: ParsedFrame): string {
  return address(
    Number(parsed.body.output_index ?? 0),
    Number(parsed.body.content_index ?? 0),
    outputText,
  );
}

export function findReviewedLane<D extends TextReviewDecision>(
  lanes: ReadonlyMap<string, ResponsesLane<D>>,
  output: number,
  content: number,
  kind: string,
  source: string,
): ResponsesLane<D> | undefined {
  const lane = lanes.get(address(output, content, kind));
  if (lane) return lane;
  return [...lanes.values()].find((open) => open.item.kind === kind && open.source === source);
}

function snapshotTexts(parsed: ParsedFrame): SnapshotText[] {
  const { body, kind } = parsed;
  const output = Number(body.output_index ?? 0);
  const texts: SnapshotText[] = [];
  const add = (index: number, content: number, type: string, text: unknown) => {
    if (typeof text === "string" && text) texts.push({ output: index, content, kind: type, text });
  };
  const addPart = (part: unknown, index: number, content: number) => {
    if (isPlainObject(part)) add(index, content, partText(part), part.text ?? part.refusal);
  };
  const addItem = (item: unknown, index: number) => {
    if (!isPlainObject(item)) return;
    for (const parts of [item.summary, item.content]) {
      if (Array.isArray(parts)) for (const [i, part] of parts.entries()) addPart(part, index, i);
    }
    if (typeof item.text === "string" && item.text) {
      add(index, 0, item.type === "reasoning" ? reasoningText : outputText, item.text);
    }
  };
  if (doneTexts[kind]) {
    add(output, contentIndex(parsed), doneTexts[kind], body.text ?? body.refusal);
  }
  if (kind === "response.content_part.done" || kind === summaryPartDone) {
    addPart(body.part, output, contentIndex(parsed));
  }
  if (kind === itemDone) addItem(body.item, output);
  if (isResponsesTerminalEvent(kind) && isPlainObject(body.response)) {
    const items = body.response.output;
    if (Array.isArray(items)) for (const [index, item] of items.entries()) addItem(item, index);
  }
  return texts;
}

export function unreviewedDeltas<D extends TextReviewDecision>(
  parsed: ParsedFrame,
  lanes: ReadonlyMap<string, ResponsesLane<D>>,
): ParsedFrame[] {
  return snapshotTexts(parsed)
    .map((snapshot) => {
      const { output, content, kind, text } = snapshot;
      const source = findReviewedLane(lanes, output, content, kind, text)?.source ?? "";
      return { ...snapshot, text: text.startsWith(source) ? text.slice(source.length) : "" };
    })
    .filter(({ text }) => text)
    .map(({ output, content, kind, text }) => ({
      kind,
      frame: { event: kind, data: "", id: "", wire: "" },
      body: {
        type: kind,
        output_index: output,
        [kind === summaryText ? "summary_index" : "content_index"]: content,
        ...(kind === outputText && { logprobs: [] }),
        delta: text,
      },
    }));
}

export function appendNotice(
  body: ObjectValue,
  text: string,
  requestId: string,
  sequence: number | undefined,
): Uint8Array[] {
  const response = isPlainObject(body.response) ? body.response : {};
  body.response = response;
  const { index, message, part, item } = appendNoticeMessage(response, text, requestId);
  const outputIndex = { output_index: index };
  const partIndex = { ...outputIndex, content_index: 0, item_id: message.id };
  const emptyPart = { ...part, text: "" };

  const frames: [string, ObjectValue][] = [
    [
      "response.output_item.added",
      { ...outputIndex, item: { ...message, status: "in_progress", content: [] } },
    ],
    ["response.content_part.added", { ...partIndex, part: emptyPart }],
    ["response.output_text.delta", { ...partIndex, delta: text }],
    ["response.output_text.done", { ...partIndex, text }],
    ["response.content_part.done", { ...partIndex, part }],
    ["response.output_item.done", { ...outputIndex, item }],
  ];
  if (sequence !== undefined) {
    body.sequence_number = sequence + frames.length;
  }
  return frames.map(([type, fields], offset) =>
    encodeSSE(
      {
        type,
        ...fields,
        ...(sequence === undefined ? {} : { sequence_number: sequence + offset }),
      },
      type,
    ),
  );
}

export function rewriteResponsesBody<D extends TextReviewDecision>(
  parsed: ParsedFrame,
  complete: boolean,
  lanes: ReadonlyMap<string, ResponsesLane<D>>,
): ObjectValue {
  const approved = (output: number, content: number, kind: string, source: string) =>
    complete ? (findReviewedLane(lanes, output, content, kind, source)?.text ?? "") : "";

  const replacePart = (part: unknown, output: number, content: number): unknown => {
    if (!isPlainObject(part)) return part;
    const value = part;
    if (typeof value.text === "string") {
      const text = approved(output, content, partText(value), value.text);
      return withoutTokenScores(
        copyExact(value, {
          ...value,
          text,
          ...((!complete || text !== value.text) && Array.isArray(value.annotations)
            ? { annotations: [] }
            : {}),
        }),
      );
    }
    if (typeof value.refusal === "string") {
      const refusal = approved(output, content, refusalText, value.refusal);
      return copyExact(value, { ...value, refusal });
    }
    return value;
  };

  const replaceItem = (item: unknown, output: number): unknown => {
    if (!isPlainObject(item)) return item;
    const value = item;
    const result = copyExact(value, { ...value });
    if (Array.isArray(value.content)) {
      result.content = value.content.map((part, i) => replacePart(part, output, i));
    }
    if (Array.isArray(value.summary)) {
      result.summary = value.summary.map((part, i) => replacePart(part, output, i));
    }
    if (typeof value.text === "string") {
      result.text = approved(
        output,
        0,
        value.type === "reasoning" ? reasoningText : outputText,
        value.text,
      );
    }
    return result;
  };

  const { body, kind } = parsed;
  const safe = withoutTokenScores(copyExact(body, { ...body }));
  const output = Number(body.output_index ?? 0);
  const content = contentIndex(parsed);
  if (typeof body.text === "string") {
    safe.text = approved(output, content, doneTexts[kind] ?? "", body.text);
  }
  if (typeof body.delta === "string" && !toolInputDeltas.has(kind)) safe.delta = "";
  if (typeof body.refusal === "string") {
    safe.refusal = approved(output, content, refusalText, body.refusal);
  }
  if (body.part) safe.part = replacePart(body.part, output, content);
  if (body.item) safe.item = replaceItem(body.item, output);
  const response = body.response;
  if (isPlainObject(response)) {
    const safeResponse = copyExact(response, { ...response });
    if (typeof response.output_text === "string") {
      safeResponse.output_text = complete
        ? [...lanes.values()]
            .filter((lane) => lane.item.kind === outputText)
            .sort((a, b) => a.output - b.output || a.content - b.content)
            .map((lane) => lane.text)
            .join("")
        : "";
    }
    if (Array.isArray(response.output)) {
      safeResponse.output = response.output.map((item, i) => replaceItem(item, i));
    }
    safe.response = safeResponse;
  }
  return safe;
}

export function collectCitationTitles(
  annotations: ReadonlyMap<string, readonly ParsedFrame[]>,
  pending: readonly PendingResponsesFrame[],
  parser: SSEParser,
): Set<string> {
  const titles = new Set<string>();
  const collect = (title: string) => {
    titles.add(title);
    return title;
  };
  for (const events of annotations.values()) {
    for (const { body } of events) mapResponsesCitationTitles(body, collect);
  }
  for (const entry of pending) {
    if (entry.kind === "approved") continue;
    const parsed = resolvePendingFrame(entry, parser);
    if (parsed) mapResponsesCitationTitles(parsed.body, collect);
  }
  return titles;
}

export function remainingTitleGrowth<D extends TextReviewDecision>(options: {
  lanes: ReadonlyMap<string, ResponsesLane<D>>;
  annotations: ReadonlyMap<string, readonly ParsedFrame[]>;
  pending: readonly PendingResponsesFrame[];
  collectTitle: (title: string) => string;
  parser: SSEParser;
}): number {
  const { lanes, annotations, pending, collectTitle, parser } = options;
  let bytes = 0;
  const measure = (parsed: ParsedFrame, body: ObjectValue, completion = true) => {
    mapResponsesCitationTitles(body, collectTitle);
    if (!completion || bytes >= STREAM_TERMINAL_BUFFER_BYTES) return;
    bytes += encodeFrame(parsed, body).byteLength;
    if (typeof body.sequence_number === "number") {
      bytes += Math.max(
        0,
        String(Number.MAX_SAFE_INTEGER).length - String(body.sequence_number).length,
      );
    }
  };
  const measureAnnotation = (parsed: ParsedFrame) => {
    const lane = lanes.get(annotationAddress(parsed));
    if (lane && lane.source === lane.text) measure(parsed, parsed.body);
  };
  for (const events of annotations.values()) for (const event of events) measureAnnotation(event);
  for (const entry of pending) {
    if (entry.kind === "approved") continue;
    const parsed = resolvePendingFrame(entry, parser);
    if (!parsed) {
      if (entry.kind === "completion") bytes += entry.chunk.byteLength;
    } else if (parsed.kind === annotationAdded) {
      measureAnnotation(parsed);
    } else {
      measure(
        parsed,
        rewriteResponsesBody(parsed, completesFrame(parsed), lanes),
        entry.kind === "completion",
      );
    }
  }
  return Math.max(0, STREAM_TERMINAL_BUFFER_BYTES - bytes);
}
