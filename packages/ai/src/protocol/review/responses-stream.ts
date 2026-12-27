import { mapResponsesCitationTitles } from "../responses/citations.ts";
import { appendNoticeMessage, withoutTokenScores } from "./response.ts";
import {
  type AuditEntry,
  type ReviewedFrame,
  type StreamTextReview,
  type TextReviewDecision,
  type TextReviewSession,
} from "./stream.ts";
import { createCitationTitleRewrites } from "../shared/citations.ts";
import { isResponsesTerminalEvent } from "../wire/finish.ts";
import { copyExact, numberLiteral, parseProviderJson } from "../wire/json.ts";
import {
  SSEParser,
  STREAM_TERMINAL_BUFFER_BYTES,
  createTerminalBuffer,
  encodeSSE,
  type SSEEvent,
} from "../wire/sse.ts";
import { ModelError, isPlainObject } from "../../values/errors.ts";

const ORDERED_PASSTHROUGH_BYTES = STREAM_TERMINAL_BUFFER_BYTES;
const MAX_REVIEWED_CHARS = STREAM_TERMINAL_BUFFER_BYTES;
const MAX_OPEN_PARTS = 4_096;
const maxSequence = Number.MAX_SAFE_INTEGER - 1_000_000_000;
const toolInputDeltas = new Set([
  "response.function_call_arguments.delta",
  "response.custom_tool_call_input.delta",
  "response.code_interpreter_call_code.delta",
]);
const annotationAdded = "response.output_text.annotation.added";
const outputText = "response.output_text.delta";
const refusalText = "response.refusal.delta";
const summaryText = "response.reasoning_summary_text.delta";
const reasoningText = "response.reasoning_text.delta";
const reviewedDeltas = new Set([outputText, refusalText, summaryText, reasoningText]);
const reasoningDeltas = new Set([summaryText, reasoningText]);
const doneTexts: Readonly<Record<string, string>> = {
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
const summaryPartDone = "response.reasoning_summary_part.done";
const itemDone = "response.output_item.done";

type ObjectValue = Record<string, unknown>;

type ParsedFrame = { frame: SSEEvent; body: ObjectValue; kind: string };

function partText(part: unknown): string {
  return (isPlainObject(part) && partTexts[String(part.type)]) || outputText;
}

function completesFrame({ kind }: ParsedFrame): boolean {
  return (
    Object.hasOwn(doneTexts, kind) ||
    kind === summaryPartDone ||
    kind === "response.content_part.done" ||
    kind === itemDone ||
    isResponsesTerminalEvent(kind)
  );
}

function completesReasoning({ kind, body }: ParsedFrame): boolean {
  if (kind === itemDone) return isPlainObject(body.item) && body.item.type === "reasoning";
  if (kind === "response.content_part.done") return partText(body.part) === reasoningText;
  return kind === summaryPartDone || reasoningDeltas.has(doneTexts[kind] ?? "");
}

function contentIndex({ kind, body }: ParsedFrame): number {
  return Number(
    (kind.includes("reasoning_summary") ? body.summary_index : body.content_index) ?? 0,
  );
}

function parseFrame(chunk: Uint8Array, maxBytes?: number): ParsedFrame | undefined {
  const frame = new SSEParser(maxBytes).feed(chunk, true)[0];
  if (!frame?.data || frame.data === "[DONE]") return undefined;
  const body = parseProviderJson(frame.data);
  return isPlainObject(body) ? { frame, body, kind: String(body.type ?? frame.event) } : undefined;
}

type SnapshotText = { output: number; content: number; kind: string; text: string };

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
    for (const parts of [item.summary, item.content])
      if (Array.isArray(parts)) for (const [i, part] of parts.entries()) addPart(part, index, i);
  };
  if (doneTexts[kind])
    add(output, contentIndex(parsed), doneTexts[kind], body.text ?? body.refusal);
  if (kind === "response.content_part.done" || kind === summaryPartDone)
    addPart(body.part, output, contentIndex(parsed));
  if (kind === itemDone) addItem(body.item, output);
  if (isResponsesTerminalEvent(kind) && isPlainObject(body.response)) {
    const items = body.response.output;
    if (Array.isArray(items)) for (const [index, item] of items.entries()) addItem(item, index);
  }
  return texts;
}

function address(output: number, content: number, kind: string) {
  return `${output}/${content}/${kind}`;
}

function encodeFrame(parsed: ParsedFrame, body: ObjectValue): Uint8Array {
  const { event } = parsed.frame;
  return encodeSSE(body, event === "message" ? undefined : event);
}

function appendNotice(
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
  return frames.map(([type, fields], index) =>
    encodeSSE(
      { type, ...fields, ...(sequence === undefined ? {} : { sequence_number: sequence + index }) },
      type,
    ),
  );
}

type Lane<D extends TextReviewDecision> = {
  output: number;
  content: number;
  session: TextReviewSession<D>;
  item: ParsedFrame;
  text: string;
  source: string;
  trailing?: ParsedFrame;
  result?: D;
};

function completesLane<D extends TextReviewDecision>(parsed: ParsedFrame, lane: Lane<D>): boolean {
  if (isResponsesTerminalEvent(parsed.kind)) return true;
  if (lane.output !== Number(parsed.body.output_index ?? 0)) return false;
  if (parsed.kind === itemDone) return true;
  if (lane.content !== contentIndex(parsed)) return false;
  return (doneTexts[parsed.kind] ?? partText(parsed.body.part)) === lane.item.kind;
}

export function createResponsesStreamReview<D extends TextReviewDecision>(
  openSession: () => TextReviewSession<D>,
  requestId: string,
): StreamTextReview<D> {
  const lanes = new Map<string, Lane<D>>();
  const pendingBytes = { completion: 0, approved: 0, passthrough: 0 };
  type PendingKind = keyof typeof pendingBytes;
  const pending: { chunk: Uint8Array; kind: PendingKind }[] = [];
  const annotations = new Map<string, ParsedFrame[]>();
  const titleRewrites = createCitationTitleRewrites();
  const audit: AuditEntry<D>[] = [];
  let approvedChars = 0;
  let sourceChars = 0;
  let lastSequence = -1;
  let notice = "";
  function reviewedLane(
    output: number,
    content: number,
    kind: string,
    source: string,
  ): Lane<D> | undefined {
    const lane = lanes.get(address(output, content, kind));
    if (lane) return lane;
    return [...lanes.values()].find((open) => open.item.kind === kind && open.source === source);
  }

  const approved = (
    output: number,
    content: number,
    kind: string,
    complete: boolean,
    source: string,
  ) => (complete ? (reviewedLane(output, content, kind, source)?.text ?? "") : "");

  function unreviewedDeltas(parsed: ParsedFrame): ParsedFrame[] {
    return snapshotTexts(parsed)
      .map((snapshot) => {
        const { output, content, kind, text } = snapshot;
        const source = reviewedLane(output, content, kind, text)?.source ?? "";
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

  function reserve(chunk: Uint8Array, kind: PendingKind): void {
    pendingBytes[kind] += chunk.byteLength;
    const limit = kind === "passthrough" ? ORDERED_PASSTHROUGH_BYTES : STREAM_TERMINAL_BUFFER_BYTES;
    if (pendingBytes[kind] > limit) {
      throw new ModelError(
        502,
        "stream_interrupted",
        kind === "passthrough"
          ? "Upstream ordered Responses frames exceed limit"
          : "Upstream terminal frames exceed limit",
      );
    }
  }

  function hold(chunk: Uint8Array, kind: PendingKind): void {
    reserve(chunk, kind);
    pending.push({ chunk, kind });
  }

  function annotationAddress(parsed: ParsedFrame): string {
    return address(
      Number(parsed.body.output_index ?? 0),
      Number(parsed.body.content_index ?? 0),
      outputText,
    );
  }

  function deferAnnotation(parsed: ParsedFrame): void {
    const key = annotationAddress(parsed);
    const events = annotations.get(key);
    if (events) events.push(parsed);
    else annotations.set(key, [parsed]);
  }

  function applyApprovedTitles(body: ObjectValue): ObjectValue {
    return titleRewrites.changed ? mapResponsesCitationTitles(body, titleRewrites.replace) : body;
  }

  function orderSequence(body: ObjectValue): number | undefined {
    const value = body.sequence_number;
    if (value === undefined) return undefined;
    const usable =
      typeof value === "number" &&
      value < maxSequence &&
      Number.isSafeInteger(value) &&
      numberLiteral(body, "sequence_number") === undefined;
    const sequence = Math.max(usable ? value : 0, lastSequence + 1);
    lastSequence = sequence;
    body.sequence_number = sequence;
    return sequence;
  }

  function encodeOrdered(parsed: ParsedFrame, body: ObjectValue): Uint8Array {
    orderSequence(body);
    return encodeFrame(parsed, body);
  }

  function approvedDelta(lane: Lane<D>, text: string): ParsedFrame {
    approvedChars += text.length;
    if (approvedChars > MAX_REVIEWED_CHARS) {
      throw new ModelError(502, "stream_interrupted", "Moderated response exceeds text limit");
    }
    lane.text += text;
    const { body, kind } = lane.item;
    return {
      ...lane.item,
      body: withoutTokenScores(copyExact(body, { ...body, type: body.type ?? kind, delta: text })),
    };
  }

  function replacePart(part: unknown, output: number, content: number, complete: boolean): unknown {
    if (!isPlainObject(part)) return part;
    const value = part;
    if (typeof value.text === "string") {
      const text = approved(output, content, partText(value), complete, value.text);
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
      const refusal = approved(output, content, refusalText, complete, value.refusal);
      return copyExact(value, { ...value, refusal });
    }
    return value;
  }

  function replaceItem(item: unknown, output: number, complete: boolean): unknown {
    if (!isPlainObject(item)) return item;
    const value = item;
    const result = copyExact(value, { ...value });
    if (Array.isArray(value.content)) {
      result.content = value.content.map((part, i) => replacePart(part, output, i, complete));
    }
    if (Array.isArray(value.summary)) {
      result.summary = value.summary.map((part, i) => replacePart(part, output, i, complete));
    }
    return result;
  }

  function rewriteBody(parsed: ParsedFrame, complete: boolean): ObjectValue {
    const { body, kind } = parsed;
    const safe = withoutTokenScores(copyExact(body, { ...body }));
    const output = Number(body.output_index ?? 0);
    const content = contentIndex(parsed);
    if (typeof body.text === "string")
      safe.text = approved(output, content, doneTexts[kind] ?? "", complete, body.text);
    if (typeof body.delta === "string" && !toolInputDeltas.has(kind)) safe.delta = "";
    if (typeof body.refusal === "string") {
      safe.refusal = approved(output, content, refusalText, complete, body.refusal);
    }
    if (body.part) safe.part = replacePart(body.part, output, content, complete);
    if (body.item) safe.item = replaceItem(body.item, output, complete);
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
        safeResponse.output = response.output.map((item, i) => replaceItem(item, i, complete));
      }
      safe.response = safeResponse;
    }
    return safe;
  }

  function remainingTitleGrowth(): number {
    let bytes = 0;
    const measure = (parsed: ParsedFrame, body: ObjectValue, completion = true) => {
      mapResponsesCitationTitles(body, titleRewrites.collect);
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
    for (const { chunk, kind } of pending) {
      if (kind === "approved") continue;
      const parsed = parseFrame(chunk);
      if (!parsed) {
        if (kind === "completion") bytes += chunk.byteLength;
      } else if (parsed.kind === annotationAdded) measureAnnotation(parsed);
      else measure(parsed, rewriteBody(parsed, completesFrame(parsed)), kind === "completion");
    }
    return Math.max(0, STREAM_TERMINAL_BUFFER_BYTES - bytes);
  }

  async function finishLane(lane: Lane<D>): Promise<D> {
    if (lane.result) return lane.result;
    const result = await lane.session.finalize();
    lane.result = result;
    audit.push(...result.audit);
    if (!result.blocked && result.emit) lane.trailing = approvedDelta(lane, result.emit);
    return result;
  }

  async function finishReasoning(parsed: ParsedFrame, chunk: Uint8Array, isTerminal: boolean) {
    const output: ReviewedFrame[] = [];
    const deferred = isTerminal || pending.length > 0;
    for (const lane of lanes.values()) {
      if (!completesLane(parsed, lane)) continue;
      const { blocked } = await finishLane(lane);
      if (blocked) return { chars: 0, blocked, output: [] };
      const { trailing } = lane;
      if (deferred || !trailing) continue;
      output.push({ chunk: encodeOrdered(trailing, trailing.body), hasText: true });
      delete lane.trailing;
    }
    if (deferred) hold(chunk, isTerminal ? "completion" : "passthrough");
    else output.push({ chunk: encodeOrdered(parsed, rewriteBody(parsed, true)), hasText: false });
    return { chars: 0, blocked: false, output };
  }

  return {
    async consume(
      chunk: Uint8Array,
      isTerminal: boolean,
    ): Promise<{ chars: number; blocked: boolean; output: ReviewedFrame[] }> {
      const parsed = parseFrame(chunk);
      const missing = parsed && completesFrame(parsed) ? unreviewedDeltas(parsed) : [];
      if (missing.length) {
        const output: ReviewedFrame[] = [];
        let chars = 0;
        for (const delta of missing) {
          const reviewed = await this.consume(encodeFrame(delta, delta.body), false);
          chars += reviewed.chars;
          output.push(...reviewed.output);
          if (reviewed.blocked) return { chars, blocked: true, output: [] };
        }
        const completed = await this.consume(chunk, isTerminal);
        return {
          chars: chars + completed.chars,
          blocked: completed.blocked,
          output: [...output, ...completed.output],
        };
      }
      if (parsed?.kind === annotationAdded) {
        reserve(chunk, "completion");
        deferAnnotation(parsed);
        return { chars: 0, blocked: false, output: [] };
      }
      if (parsed && completesReasoning(parsed)) return finishReasoning(parsed, chunk, isTerminal);
      const completion = isTerminal || (parsed !== undefined && completesFrame(parsed));
      const deferred = completion || pending.length > 0;
      if (!parsed || !reviewedDeltas.has(parsed.kind) || typeof parsed.body.delta !== "string") {
        if (deferred) {
          hold(chunk, completion ? "completion" : "passthrough");
          return { chars: 0, blocked: false, output: [] };
        }
        const rendered = parsed ? encodeOrdered(parsed, rewriteBody(parsed, false)) : chunk;
        return { chars: 0, blocked: false, output: [{ chunk: rendered, hasText: false }] };
      }
      const { body, kind } = parsed;
      const { delta } = parsed.body as { delta: string };
      const output = Number(body.output_index ?? 0);
      const content = contentIndex(parsed);
      const key = address(output, content, kind);
      let lane = lanes.get(key);
      if (!lane) {
        if ([...lanes.values()].filter((open) => !open.result).length >= MAX_OPEN_PARTS) {
          throw new ModelError(502, "stream_interrupted", "Moderated response exceeds part limit");
        }
        lane = { output, content, session: openSession(), item: parsed, text: "", source: "" };
        lanes.set(key, lane);
      }
      if (lane.result) {
        lane.session = openSession();
        delete lane.result;
      }
      sourceChars += delta.length;
      if (sourceChars > MAX_REVIEWED_CHARS)
        throw new ModelError(502, "stream_interrupted", "Moderated response exceeds text limit");
      lane.source += delta;
      lane.item = parsed;
      const decision = await lane.session.push(delta);
      if (decision.blocked || !decision.emit) {
        return { chars: delta.length, blocked: decision.blocked, output: [] };
      }
      const approved = approvedDelta(lane, decision.emit);
      if (deferred) {
        hold(encodeFrame(approved, approved.body), "approved");
        return { chars: delta.length, blocked: false, output: [] };
      }
      const rendered = encodeOrdered(approved, approved.body);
      return {
        chars: delta.length,
        blocked: false,
        output: [{ chunk: rendered, hasText: true }],
      };
    },
    isBlocked(): boolean {
      return [...lanes.values()].some((lane) => lane.session.isBlocked());
    },
    async cancelPending(): Promise<void> {
      await Promise.all([...lanes.values()].map((lane) => lane.session.cancelPending()));
    },
    holdTerminal(...chunks: Uint8Array[]): void {
      for (const chunk of chunks) hold(chunk, "completion");
    },
    async finalize(): Promise<D> {
      let decision: D | undefined;
      for (const lane of lanes.values()) {
        const result = await finishLane(lane);
        if (!decision || (!decision.blocked && result.blocked)) decision = result;
      }
      if (!decision) {
        decision = await openSession().finalize();
        audit.push(...decision.audit);
        if (!decision.blocked) notice = decision.emit;
      }
      if (!decision.blocked) {
        const titles = new Set<string>();
        const collect = (title: string) => (titles.add(title), title);
        for (const events of annotations.values()) {
          for (const { body } of events) mapResponsesCitationTitles(body, collect);
        }
        for (const { chunk, kind } of pending) {
          if (kind === "approved") continue;
          const parsed = parseFrame(chunk);
          if (parsed) mapResponsesCitationTitles(parsed.body, collect);
        }
        let growthLimit: number | undefined;
        for (const title of titles) {
          const session = openSession();
          try {
            const { emit } = await session.push(title);
            const result = await session.finalize();
            audit.push(...result.audit);
            if (result.blocked) {
              decision = result;
              break;
            }
            const replacement = emit + result.emit;
            if (replacement !== title) {
              growthLimit ??= remainingTitleGrowth();
              titleRewrites.approve(title, replacement, growthLimit);
            }
          } finally {
            await session.cancelPending();
          }
        }
      }
      return { ...decision, audit, emit: "" };
    },
    prepareTerminal() {
      const result = createTerminalBuffer(
        2 * STREAM_TERMINAL_BUFFER_BYTES + ORDERED_PASSTHROUGH_BYTES,
      );
      let found = false;
      const flushLanes = (completion?: ParsedFrame) => {
        for (const [key, lane] of lanes) {
          if (completion && !completesLane(completion, lane)) continue;
          if (lane.trailing) {
            const frame = lane.trailing;
            result.push(encodeOrdered(frame, frame.body));
            delete lane.trailing;
          }
          const events = annotations.get(key);
          if (!events) continue;
          if (lane.source === lane.text) {
            for (const event of events)
              result.push(encodeOrdered(event, applyApprovedTitles(event.body)));
          }
          annotations.delete(key);
        }
      };
      for (const { chunk, kind } of pending) {
        const parsed = parseFrame(
          chunk,
          kind === "approved" ? STREAM_TERMINAL_BUFFER_BYTES : undefined,
        );
        if (!parsed) {
          result.push(chunk);
          continue;
        }
        if (parsed.kind === annotationAdded) {
          deferAnnotation(parsed);
          continue;
        }
        const completes = completesFrame(parsed);
        if (completes) flushLanes(parsed);
        const safe =
          kind === "approved" ? parsed.body : applyApprovedTitles(rewriteBody(parsed, completes));
        if (isResponsesTerminalEvent(parsed.kind)) {
          if (found) continue;
          found = true;
          if (notice) {
            const sequence = orderSequence(safe);
            const frames = appendNotice(safe, notice, requestId, sequence);
            result.push(...frames, encodeFrame(parsed, safe));
            if (sequence !== undefined) lastSequence = sequence + frames.length;
            continue;
          }
        }
        result.push(encodeOrdered(parsed, safe));
      }
      if (notice && !found) {
        throw new ModelError(
          502,
          "invalid_upstream",
          "Responses stream has no terminal event for moderated output",
        );
      }
      flushLanes();
      return result;
    },
  };
}
