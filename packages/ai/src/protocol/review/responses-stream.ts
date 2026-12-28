import { ModelError, isPlainObject } from "../../values/errors.ts";
import { mapResponsesCitationTitles } from "../responses/citations.ts";
import { createCitationTitleRewrites } from "../shared/citations.ts";
import { isResponsesTerminalEvent } from "../wire/finish.ts";
import { copyExact, numberLiteral } from "../wire/json.ts";
import { SSEParser, STREAM_TERMINAL_BUFFER_BYTES, createTerminalBuffer } from "../wire/sse.ts";
import {
  assertByteBudget,
  type AuditEntry,
  type ReviewedFrame,
  type StreamTextReview,
  type TextReviewDecision,
  type TextReviewSession,
} from "./lane-buffer.ts";
import { withoutTokenScores } from "./response.ts";
import {
  address,
  annotationAdded,
  annotationAddress,
  appendNotice,
  collectCitationTitles,
  completesFrame,
  contentIndex,
  doneTexts,
  encodeFrame,
  itemDone,
  outputText,
  parseFrame,
  partText,
  reasoningText,
  refusalText,
  remainingTitleGrowth,
  resolvePendingFrame,
  rewriteResponsesBody,
  summaryText,
  unreviewedDeltas,
  type ObjectValue,
  type ParsedFrame,
  type PendingResponsesFrame,
  type PendingResponsesKind,
  type ResponsesLane,
} from "./responses-rewrite.ts";

const ORDERED_PASSTHROUGH_BYTES = STREAM_TERMINAL_BUFFER_BYTES;
const MAX_REVIEWED_CHARS = STREAM_TERMINAL_BUFFER_BYTES;
const MAX_OPEN_PARTS = 4_096;
const maxSequence = Number.MAX_SAFE_INTEGER - 1_000_000_000;
const reviewedDeltas = new Set([outputText, refusalText, summaryText, reasoningText]);
const reasoningDeltas = new Set([summaryText, reasoningText]);

function completesReasoning({ kind, body }: ParsedFrame): boolean {
  if (kind === "response.output_item.done") {
    return isPlainObject(body.item) && body.item.type === "reasoning";
  }
  if (kind === "response.content_part.done") return partText(body.part) === reasoningText;
  return (
    kind === "response.reasoning_summary_part.done" || reasoningDeltas.has(doneTexts[kind] ?? "")
  );
}

function completesLane<D extends TextReviewDecision>(
  parsed: ParsedFrame,
  lane: ResponsesLane<D>,
): boolean {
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
  const lanes = new Map<string, ResponsesLane<D>>();
  const sseParser = new SSEParser();
  const pendingBytes = { completion: 0, approved: 0, passthrough: 0 };
  const pending: PendingResponsesFrame[] = [];
  const annotations = new Map<string, ParsedFrame[]>();
  const titleRewrites = createCitationTitleRewrites();
  const audit: AuditEntry<D>[] = [];
  let approvedChars = 0;
  let sourceChars = 0;
  let lastSequence = -1;
  let notice = "";

  function reserve(chunk: Uint8Array, kind: PendingResponsesKind): void {
    pendingBytes[kind] += chunk.byteLength;
    assertByteBudget(
      pendingBytes[kind],
      kind === "passthrough" ? ORDERED_PASSTHROUGH_BYTES : STREAM_TERMINAL_BUFFER_BYTES,
      kind === "passthrough"
        ? "Upstream ordered Responses frames exceed limit"
        : "Upstream terminal frames exceed limit",
    );
  }

  function hold(chunk: Uint8Array, kind: PendingResponsesKind, parsed?: ParsedFrame | null): void {
    reserve(chunk, kind);
    pending.push(parsed !== undefined ? { chunk, kind, parsed } : { chunk, kind });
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

  function approvedDelta(lane: ResponsesLane<D>, text: string): ParsedFrame {
    approvedChars += text.length;
    assertByteBudget(approvedChars, MAX_REVIEWED_CHARS, "Moderated response exceeds text limit");
    lane.text += text;
    const { body, kind } = lane.item;
    return {
      ...lane.item,
      body: withoutTokenScores(copyExact(body, { ...body, type: body.type ?? kind, delta: text })),
    };
  }

  async function finishLane(lane: ResponsesLane<D>): Promise<D> {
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
    if (deferred) hold(chunk, isTerminal ? "completion" : "passthrough", parsed);
    else {
      output.push({
        chunk: encodeOrdered(parsed, rewriteResponsesBody(parsed, true, lanes)),
        hasText: false,
      });
    }
    return { chars: 0, blocked: false, output };
  }

  return {
    async consume(
      chunk: Uint8Array,
      isTerminal: boolean,
    ): Promise<{ chars: number; blocked: boolean; output: ReviewedFrame[] }> {
      const parsed = parseFrame(chunk, undefined, sseParser);
      const missing = parsed && completesFrame(parsed) ? unreviewedDeltas(parsed, lanes) : [];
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
          hold(chunk, completion ? "completion" : "passthrough", parsed ?? null);
          return { chars: 0, blocked: false, output: [] };
        }
        const rendered = parsed
          ? encodeOrdered(parsed, rewriteResponsesBody(parsed, false, lanes))
          : chunk;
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
      assertByteBudget(sourceChars, MAX_REVIEWED_CHARS, "Moderated response exceeds text limit");
      lane.source += delta;
      lane.item = parsed;
      const decision = await lane.session.push(delta);
      if (decision.blocked || !decision.emit) {
        return { chars: delta.length, blocked: decision.blocked, output: [] };
      }
      const approved = approvedDelta(lane, decision.emit);
      if (deferred) {
        hold(encodeFrame(approved, approved.body), "approved", approved);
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
        const titles = collectCitationTitles(annotations, pending, sseParser);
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
              growthLimit ??= remainingTitleGrowth({
                lanes,
                annotations,
                pending,
                collectTitle: titleRewrites.collect,
                parser: sseParser,
              });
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
            for (const event of events) {
              result.push(encodeOrdered(event, applyApprovedTitles(event.body)));
            }
          }
          annotations.delete(key);
        }
      };
      for (const entry of pending) {
        const { chunk, kind } = entry;
        const parsed = resolvePendingFrame(
          entry,
          sseParser,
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
          kind === "approved"
            ? parsed.body
            : applyApprovedTitles(rewriteResponsesBody(parsed, completes, lanes));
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
