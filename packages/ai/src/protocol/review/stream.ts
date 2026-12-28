import { ModelError, optionalObject } from "../../values/errors.ts";
import { hasChoiceFinishReason, hasConversationCompletion, reportsError } from "../wire/finish.ts";
import { copyExact, parseProviderJson } from "../wire/json.ts";
import { SSEParser, encodeSSE, hasSseSubstantiveContent } from "../wire/sse.ts";
import { createCandidateStreamReview } from "./candidates.ts";
import { createChatStreamReviewer } from "./chat-stream.ts";
import {
  choiceFrame,
  geminiParts,
  messagesText,
  singleCandidate,
  withSingleCandidate,
  withoutChoiceSourceText,
} from "./frames.ts";
import { consumeGeminiStreamFrame } from "./gemini-stream.ts";
import {
  MODERATED_SUFFIX_BYTES,
  createReviewLaneBuffer,
  type AuditEntry,
  type ConversationReviewStep,
  type InternalConversationStreamReview,
  type PreParsedReviewFrame,
  type Render,
  type ReviewLane,
  type ReviewedFrame,
  type StreamTextReview,
  type StreamTextReviewOptions,
  type TextReviewDecision,
  type TextReviewSession,
} from "./lane-buffer.ts";
import { createMessagesStreamReviewer } from "./messages-stream.ts";
import { hasGeneratedResponseOutput, type ReviewedOperation } from "./response.ts";
import { createResponsesStreamReview } from "./responses-stream.ts";
import { createThoughtReview } from "./thoughts.ts";

export type {
  AuditEntry,
  ReviewedFrame,
  StreamTextReview,
  StreamTextReviewOptions,
  TextReviewDecision,
  TextReviewSession,
};

type ObjectValue = Record<string, unknown>;
type ContentProtocol = Exclude<ReviewedOperation, "responses">;

function createConversationStreamReview<D extends TextReviewDecision>(
  protocol: ContentProtocol,
  openSession: () => TextReviewSession<D>,
  { requestId, model, reasoningPath }: StreamTextReviewOptions,
  index = 0,
): InternalConversationStreamReview<D> {
  const laneBuffer = createReviewLaneBuffer(openSession);
  const thoughts = createThoughtReview(openSession);
  const sseParser = new SSEParser(MODERATED_SUFFIX_BYTES);
  const messagesReviewer = protocol === "messages" ? createMessagesStreamReviewer() : undefined;
  const chatReviewer = protocol === "chat" ? createChatStreamReviewer(reasoningPath) : undefined;
  const sideAudit: AuditEntry<D>[] = [];
  let citationSession: TextReviewSession<D> | undefined;
  let blockedSide: D | undefined;
  let identity: ObjectValue | undefined;
  let notice = "";

  async function reviewCitation(
    raw: unknown,
    field: "cited_text" | "title" = "cited_text",
  ): Promise<unknown> {
    const citation = optionalObject(raw);
    const text = citation[field];
    if (blockedSide || typeof text !== "string" || !text) return raw;
    citationSession = openSession();
    const { emit } = await citationSession.push(text);
    const result = await citationSession.finalize();
    citationSession = undefined;
    sideAudit.push(...result.audit);
    if (result.blocked) blockedSide = result;
    return copyExact(citation, { ...citation, [field]: emit + result.emit });
  }

  async function closeThoughts(): Promise<Uint8Array[]> {
    const { chunks, audit, blocked } = await thoughts.close();
    sideAudit.push(...audit);
    blockedSide ??= blocked;
    return chunks;
  }

  function noticeFrames(): Uint8Array[] {
    if (protocol === "chat" || protocol === "completions") {
      const envelope = identity ?? {
        id: `gen_${requestId.replaceAll("-", "")}`,
        object: protocol === "chat" ? "chat.completion.chunk" : "text_completion",
        model,
      };
      const output = protocol === "chat" ? { delta: { content: notice } } : { text: notice };
      return [choiceFrame(envelope, { index }, output)];
    }
    if (protocol === "gemini") {
      return [geminiParts(identity ?? {}, { index }, { role: "model" }, [{ text: notice }])];
    }
    const block = (messagesReviewer?.highestIndex ?? -1) + 1;
    return [
      encodeSSE(
        { type: "content_block_start", index: block, content_block: { type: "text", text: "" } },
        "content_block_start",
      ),
      messagesText(block, notice),
      encodeSSE({ type: "content_block_stop", index: block }, "content_block_stop"),
    ];
  }

  function openSessions(): TextReviewSession<D>[] {
    return [laneBuffer.session, citationSession, ...thoughts.sessions()].filter(
      (open) => open !== undefined,
    );
  }

  async function consumeInternal(
    chunk: Uint8Array | undefined,
    terminal: boolean,
    preParsed?: PreParsedReviewFrame,
  ) {
    const output: ReviewedFrame[] = [];
    let chars = 0;
    let blocked = false;
    let active: ReviewLane | undefined;

    function publish(frameChunk: Uint8Array, hasText?: boolean, completion = false): void {
      laneBuffer.publish(output, frameChunk, terminal, hasText, completion);
    }

    function closeTail(): void {
      laneBuffer.closeTail(terminal);
    }

    async function review(
      text: string,
      render: Render,
      laneIndex?: number,
      atomic = false,
    ): Promise<boolean> {
      if (!text.length) return blocked;
      const pushed = await laneBuffer.pushText(text, render, laneIndex, atomic);
      active = pushed.lane;
      chars += pushed.chars;
      blocked = pushed.blocked;
      return blocked;
    }

    async function reviewThought(key: string, text: string, render: Render): Promise<boolean> {
      if (!text) return blocked;
      closeTail();
      chars += text.length;
      laneBuffer.addSourceBytes(Buffer.byteLength(text));
      const reviewed = await thoughts.push(key, text, render);
      blocked = reviewed.blocked;
      if (reviewed.chunk) publish(reviewed.chunk, true);
      return blocked;
    }

    async function endThoughts(): Promise<boolean> {
      for (const thoughtChunk of await closeThoughts()) publish(thoughtChunk, true);
      blocked ||= blockedSide !== undefined;
      return blocked;
    }

    function result() {
      laneBuffer.flushOutput(output, terminal, active, blocked);
      return { output, chars, blocked };
    }

    let event = preParsed?.event;
    if (!preParsed) {
      sseParser.reset();
      const events = sseParser.feed(chunk!, true);
      if (events.length > 1) {
        throw new ModelError(502, "invalid_upstream", "Expected one client stream event");
      }
      event = events[0];
    }
    if (!event?.data || event.data === "[DONE]") {
      if (protocol !== "messages" && terminal) closeTail();
      publish(chunk!, undefined, event?.data === "[DONE]");
      return result();
    }
    const received = preParsed?.body ?? optionalObject(parseProviderJson(event.data));
    const body = protocol === "messages" ? received : withSingleCandidate(received, index);
    let currentChunk = body !== received ? undefined : chunk;
    const ensureChunk = (): Uint8Array => {
      currentChunk ??= encodeSSE(body, event!.event === "message" ? undefined : event!.event);
      return currentChunk;
    };
    const kind = typeof body.type === "string" ? body.type : event.event;
    const completion =
      protocol === "completions"
        ? hasChoiceFinishReason(body)
        : hasConversationCompletion(protocol, body, kind);
    if (event.event === "error" || reportsError(body.error) || kind === "error") {
      publish(ensureChunk(), false);
      return result();
    }
    if (protocol === "completions") {
      const choice = withoutChoiceSourceText(singleCandidate(body.choices));
      identity ??= typeof body.id === "string" ? body : undefined;
      const text = typeof choice.text === "string" ? choice.text : "";
      await review(text, (approved) => choiceFrame(body, choice, { text: approved }));
      if (blocked) return result();
      if (completion || terminal) closeTail();
      if (!text || completion || body.usage) {
        const residual = text ? copyExact(choice, { ...choice, text: "" }) : choice;
        const choices = Object.keys(choice).length ? [residual] : body.choices;
        publish(encodeSSE(copyExact(body, { ...body, choices })), undefined, completion);
      }
      return result();
    }

    const step: ConversationReviewStep = {
      body,
      get chunk() {
        return ensureChunk();
      },
      event,
      kind,
      terminal,
      completion,
      publish,
      review,
      reviewThought,
      endThoughts,
      reviewCitation,
      syncSideBlocked() {
        blocked = blockedSide !== undefined;
        return blocked;
      },
      closeTail,
      closeMessageLane(laneIndex) {
        laneBuffer.closeMessageLane(laneIndex, terminal);
      },
      closeAllMessageLanes() {
        laneBuffer.closeAllMessageLanes(true);
      },
      reservePending(bytes) {
        laneBuffer.reservePending(bytes);
      },
      startThoughtRun() {
        thoughts.startRun();
      },
      keepsThoughtSignature() {
        return thoughts.keepsSignature();
      },
      setIdentity(value) {
        identity ??= value;
      },
    };

    if (messagesReviewer) await messagesReviewer.consume(step);
    else if (chatReviewer) await chatReviewer.consume(step);
    else await consumeGeminiStreamFrame(step);
    return result();
  }

  return {
    consume(chunk: Uint8Array, terminal: boolean) {
      return consumeInternal(chunk, terminal);
    },
    consumeParsed(chunk: Uint8Array | undefined, terminal: boolean, parsed: PreParsedReviewFrame) {
      return consumeInternal(chunk, terminal, parsed);
    },
    isBlocked(): boolean {
      return blockedSide !== undefined || openSessions().some((open) => open.isBlocked());
    },
    async cancelPending(): Promise<void> {
      await Promise.all(openSessions().map((open) => open.cancelPending()));
    },
    async finalize(): Promise<D> {
      if (!blockedSide) {
        for (const chunk of await closeThoughts()) laneBuffer.holdTerminalChunk(chunk);
      }
      if (blockedSide) {
        const reviewed = (await laneBuffer.finalizeExistingSession())?.audit ?? [];
        return { ...blockedSide, audit: [...reviewed, ...sideAudit] };
      }
      const decision = await laneBuffer.finalizeSession();
      const result = { ...decision, audit: [...decision.audit, ...sideAudit] };
      if (result.blocked) return result;
      notice = laneBuffer.commitFinalEmit(result.emit);
      return result;
    },
    holdTerminal: undefined,
    prepareTerminal() {
      let terminalFlusher:
        ReturnType<NonNullable<typeof chatReviewer>["createTerminalFlusher"]> | undefined;
      return laneBuffer.prepareTerminal({
        hasNotice: () => Boolean(notice),
        takeNoticeFrames: () => {
          const frames = noticeFrames();
          notice = "";
          return frames;
        },
        onCompletion: (push, textUnchanged) => {
          terminalFlusher ??= chatReviewer?.createTerminalFlusher(textUnchanged, thoughts.approves);
          terminalFlusher?.onCompletion(push);
        },
        onFinish: (push, textUnchanged) => {
          terminalFlusher ??= chatReviewer?.createTerminalFlusher(textUnchanged, thoughts.approves);
          terminalFlusher?.onFinish(push);
        },
      });
    },
  };
}

export function createStreamTextReview<D extends TextReviewDecision>(
  operation: ReviewedOperation,
  openSession: () => TextReviewSession<D>,
  options: StreamTextReviewOptions,
) {
  const review =
    operation === "responses"
      ? createResponsesStreamReview(openSession, options.requestId)
      : operation === "messages" || (options.candidates ?? 1) === 1
        ? createConversationStreamReview(operation, openSession, options)
        : createCandidateStreamReview(operation, MODERATED_SUFFIX_BYTES, (candidate) =>
            createConversationStreamReview(operation, openSession, options, candidate),
          );
  const inspectParser = new SSEParser();
  function hasOutput(chunk: Uint8Array) {
    inspectParser.reset(chunk.byteLength);
    const event = inspectParser.feed(chunk, true)[0];
    if (!event?.data || event.data === "[DONE]") return false;
    if (operation === "completions" || operation === "responses") {
      const body = optionalObject(parseProviderJson(event.data));
      if (operation === "completions") return hasGeneratedResponseOutput(body, operation);
      if (body.response) {
        return hasGeneratedResponseOutput(optionalObject(body.response), operation);
      }
      if (body.item) return hasGeneratedResponseOutput({ output: [body.item] }, operation);
    }
    return hasSseSubstantiveContent(event, operation, { chatReasoningPath: options.reasoningPath });
  }
  return {
    ...review,
    hasOutput,
    firstTerminalOutput(chunks: Iterable<Uint8Array>) {
      for (const chunk of chunks) if (hasOutput(chunk)) return chunk;
      return undefined;
    },
  };
}
