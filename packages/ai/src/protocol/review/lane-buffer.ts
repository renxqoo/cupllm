import { ModelError } from "../../values/errors.ts";
import { STREAM_TERMINAL_BUFFER_BYTES, createTerminalBuffer, type SSEEvent } from "../wire/sse.ts";
import { scalarBoundary, textBoundaryMap } from "./response.ts";

export type TextReviewDecision = { blocked: boolean; emit: string; audit: readonly unknown[] };

export type TextReviewSession<D extends TextReviewDecision> = {
  push(text: string): Promise<{ emit: string; blocked: boolean }>;
  finalize(): Promise<D>;
  isBlocked(): boolean;
  cancelPending(): Promise<void>;
  preservesTextPositions(): boolean;
};

export type ReviewedFrame = { chunk: Uint8Array; hasText?: boolean };

export type StreamTextReview<D extends TextReviewDecision> = {
  consume(
    chunk: Uint8Array,
    terminal: boolean,
  ): Promise<{ output: ReviewedFrame[]; chars: number; blocked: boolean }>;
  isBlocked(): boolean;
  cancelPending(): Promise<void>;
  finalize(): Promise<D>;
  holdTerminal: ((...chunks: Uint8Array[]) => void) | undefined;
  prepareTerminal(): ReturnType<typeof createTerminalBuffer>;
};

export type PreParsedReviewFrame = {
  readonly event: SSEEvent | undefined;
  readonly body: Record<string, unknown> | undefined;
};

export type InternalConversationStreamReview<D extends TextReviewDecision> = StreamTextReview<D> & {
  consumeParsed(
    chunk: Uint8Array | undefined,
    terminal: boolean,
    parsed: PreParsedReviewFrame,
  ): Promise<{ output: ReviewedFrame[]; chars: number; blocked: boolean }>;
};

export type StreamTextReviewOptions = {
  requestId: string;
  model: string;
  reasoningPath?: readonly string[] | undefined;
  candidates?: number | undefined;
};

export type AuditEntry<D extends TextReviewDecision> = D["audit"][number];

export type Render = (text: string) => Uint8Array;

export type ReviewLane = { render: Render; end?: number; atomic: boolean };

export type QueuedFrame =
  | (ReviewedFrame & { completion: boolean; onCommit: boolean; bytes: number })
  | { lane: ReviewLane; onCommit: boolean };

export type ConversationReviewStep = {
  readonly body: Record<string, unknown>;
  readonly chunk: Uint8Array;
  readonly event: SSEEvent;
  readonly kind: string;
  readonly terminal: boolean;
  readonly completion: boolean;
  publish(chunk: Uint8Array, hasText?: boolean, completion?: boolean): void;
  review(text: string, render: Render, index?: number, atomic?: boolean): Promise<boolean>;
  reviewThought(key: string, text: string, render: Render): Promise<boolean>;
  endThoughts(): Promise<boolean>;
  reviewCitation(raw: unknown, field?: "cited_text" | "title"): Promise<unknown>;
  syncSideBlocked(): boolean;
  closeTail(): void;
  closeMessageLane(index: number): void;
  closeAllMessageLanes(): void;
  reservePending(bytes: number): void;
  startThoughtRun(): void;
  keepsThoughtSignature(): boolean;
  setIdentity(value: Record<string, unknown>): void;
};

export const MODERATED_SUFFIX_BYTES = STREAM_TERMINAL_BUFFER_BYTES;

const MAX_TEXT_PARTS = 16_384;

export function assertByteBudget(bytes: number, limit: number, message: string): void {
  if (bytes > limit) {
    throw new ModelError(502, "stream_interrupted", message);
  }
}

export function createReviewLaneBuffer<D extends TextReviewDecision>(
  openSession: () => TextReviewSession<D>,
) {
  const lanes: ReviewLane[] = [];
  const pending: QueuedFrame[] = [];
  const messageLanes = new Map<number, ReviewLane>();
  let session: TextReviewSession<D> | undefined;
  let tailLane: ReviewLane | undefined;
  let pendingBytes = 0;
  let sourceText = "";
  let sourceBytes = 0;
  let approvedText = "";
  let deliveredChars = 0;
  let trimmedChars = 0;
  let textDiverged = false;
  let heldTextBytes = 0;

  function compactDelivered(): void {
    if (!session?.preservesTextPositions()) return;
    let maxCut = Math.min(deliveredChars - trimmedChars, sourceText.length, approvedText.length);
    if (maxCut <= 0) return;
    if ((approvedText.charCodeAt(maxCut - 1) & 0xfc00) === 0xd800) {
      maxCut--;
      if (maxCut <= 0) return;
    }
    if (!textDiverged) {
      const srcPrefix = maxCut === sourceText.length ? sourceText : sourceText.slice(0, maxCut);
      const appPrefix =
        maxCut === approvedText.length ? approvedText : approvedText.slice(0, maxCut);
      if (srcPrefix !== appPrefix) textDiverged = true;
    }
    sourceText = maxCut === sourceText.length ? "" : sourceText.slice(maxCut);
    approvedText = maxCut === approvedText.length ? "" : approvedText.slice(maxCut);
    trimmedChars += maxCut;
  }

  function assertBudget(): void {
    assertByteBudget(sourceBytes, MODERATED_SUFFIX_BYTES, "Moderated stream suffix exceeds limit");
    assertByteBudget(
      pendingBytes + heldTextBytes,
      MODERATED_SUFFIX_BYTES,
      "Moderated stream suffix exceeds limit",
    );
  }

  function reservePending(bytes: number): void {
    pendingBytes += bytes;
    assertBudget();
  }

  function addSourceBytes(bytes: number): void {
    sourceBytes += bytes;
    assertBudget();
  }

  function hold(entry: QueuedFrame, bytes: number): void {
    pending.push(entry);
    pendingBytes += bytes;
    assertBudget();
  }

  function closeLane(lane: ReviewLane | undefined, onCommit = false): void {
    if (!lane || lane.end !== undefined) return;
    lane.end = trimmedChars + sourceText.length;
    hold({ lane, onCommit }, 32);
  }

  function laneFor(index: number | undefined, render: Render, atomic: boolean): ReviewLane {
    const existing = index === undefined ? tailLane : messageLanes.get(index);
    if (existing) return existing;
    if (lanes.length >= MAX_TEXT_PARTS) {
      throw new ModelError(502, "stream_interrupted", "Moderated stream has too many text parts");
    }
    const lane: ReviewLane = { render, atomic };
    lanes.push(lane);
    if (index === undefined) tailLane = lane;
    else messageLanes.set(index, lane);
    return lane;
  }

  function addApproved(text: string): void {
    if (!text) return;
    approvedText = approvedText ? approvedText + text : text;
    heldTextBytes += Buffer.byteLength(text);
  }

  function readApproved(end: number): string {
    const localDelivered = deliveredChars - trimmedChars;
    const localTarget = Math.max(localDelivered, end - trimmedChars);
    const localBoundary = Math.max(localDelivered, scalarBoundary(approvedText, localTarget));
    const text =
      localDelivered === 0 && localBoundary === approvedText.length
        ? approvedText
        : approvedText.slice(localDelivered, localBoundary);
    heldTextBytes -= Buffer.byteLength(text);
    deliveredChars = trimmedChars + localBoundary;
    compactDelivered();
    return text;
  }

  function releaseReady(output: ReviewedFrame[]): void {
    let count = 0;
    for (const entry of pending) {
      if (entry.onCommit) break;
      if ("lane" in entry) {
        const { end, render, atomic } = entry.lane;
        if (!session?.preservesTextPositions()) break;
        const available = Math.min(trimmedChars + approvedText.length, end!);
        if (atomic && available < end!) break;
        const text = readApproved(available);
        if (text || atomic) output.push({ chunk: render(text), hasText: text.length > 0 });
        if (available < end!) break;
        pendingBytes -= 32;
      } else {
        output.push(entry);
        pendingBytes -= entry.bytes;
      }
      count++;
    }
    if (count > 0) pending.splice(0, count);
  }

  return {
    get session(): TextReviewSession<D> | undefined {
      return session;
    },
    reservePending,
    addSourceBytes,
    holdTerminalChunk(chunk: Uint8Array): void {
      hold({ chunk, completion: false, onCommit: true, bytes: chunk.byteLength }, chunk.byteLength);
    },
    publish(
      output: ReviewedFrame[],
      chunk: Uint8Array,
      terminal: boolean,
      hasText?: boolean,
      completion = false,
    ): void {
      const frame: ReviewedFrame = { chunk, ...(hasText !== undefined ? { hasText } : {}) };
      if (terminal || completion || pending.length > 0) {
        const bytes = Math.max(chunk.byteLength, 32);
        hold({ ...frame, completion, onCommit: terminal || completion, bytes }, bytes);
      } else {
        output.push(frame);
      }
    },
    async pushText(
      text: string,
      render: Render,
      index?: number,
      atomic = false,
    ): Promise<{ lane?: ReviewLane; chars: number; blocked: boolean }> {
      if (!text.length) return { chars: 0, blocked: false };
      const lane = laneFor(index, render, atomic);
      lane.render = render;
      sourceText = sourceText ? sourceText + text : text;
      sourceBytes += Buffer.byteLength(text);
      assertBudget();
      const decision = await (session ??= openSession()).push(text);
      if (!decision.blocked) addApproved(decision.emit);
      return { lane, chars: text.length, blocked: decision.blocked };
    },
    closeTail(onCommit = false): void {
      closeLane(tailLane, onCommit);
      tailLane = undefined;
    },
    closeMessageLane(index: number, onCommit = false): void {
      closeLane(messageLanes.get(index), onCommit);
    },
    closeAllMessageLanes(onCommit = true): void {
      for (const lane of messageLanes.values()) closeLane(lane, onCommit);
    },
    flushOutput(
      output: ReviewedFrame[],
      terminal: boolean,
      active: ReviewLane | undefined,
      blocked: boolean,
    ): void {
      if (blocked) return;
      releaseReady(output);
      if (
        !terminal &&
        pending.length === 0 &&
        active &&
        active.end === undefined &&
        !active.atomic
      ) {
        const text = readApproved(trimmedChars + approvedText.length);
        if (text) output.push({ chunk: active.render(text), hasText: true });
      }
      assertBudget();
    },
    async finalizeExistingSession(): Promise<D | undefined> {
      return session?.finalize();
    },
    async finalizeSession(): Promise<D> {
      return (session ??= openSession()).finalize();
    },
    commitFinalEmit(emit: string): string {
      if (!lanes.length) return emit;
      addApproved(emit);
      assertBudget();
      for (const lane of lanes) closeLane(lane);
      return "";
    },
    prepareTerminal(options: {
      hasNotice: () => boolean;
      takeNoticeFrames: () => Uint8Array[];
      onCompletion?: (push: (...chunks: Uint8Array[]) => void, textUnchanged: boolean) => void;
      onFinish?: (push: (...chunks: Uint8Array[]) => void, textUnchanged: boolean) => void;
    }) {
      const result = createTerminalBuffer(MODERATED_SUFFIX_BYTES);
      const offset = session?.preservesTextPositions()
        ? (position: number) => position
        : textBoundaryMap(sourceText, approvedText);
      const textUnchanged = !textDiverged && sourceText === approvedText;
      const push = (...chunks: Uint8Array[]) => {
        if (chunks.length) result.push(...chunks);
      };
      for (const entry of pending) {
        if ("lane" in entry) {
          const text = readApproved(offset(entry.lane.end!));
          if (text || entry.lane.atomic) result.push(entry.lane.render(text));
        } else {
          if (entry.completion) {
            if (options.hasNotice()) push(...options.takeNoticeFrames());
            options.onCompletion?.(push, textUnchanged);
          }
          result.push(entry.chunk);
        }
      }
      if (options.hasNotice()) push(...options.takeNoticeFrames());
      options.onFinish?.(push, textUnchanged);
      return result;
    },
  };
}
