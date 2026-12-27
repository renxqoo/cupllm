import { mapChatCitationTitle } from "../chat/citations.ts";
import {
  hasGeneratedResponseOutput,
  scalarBoundary,
  textBoundaryMap,
  type ReviewedOperation,
  takeThoughtSignature,
  withoutGeminiSourceText,
} from "./response.ts";
import {
  chatDelta,
  choiceFrame,
  geminiParts,
  messagesText,
  singleCandidate,
  withSingleCandidate,
  withoutChoiceSourceText,
} from "./frames.ts";
import { createCandidateStreamReview } from "./candidates.ts";
import { createThoughtReview } from "./thoughts.ts";
import { createResponsesStreamReview } from "./responses-stream.ts";
import {
  customChatReasoningPath,
  nestChatPath,
  omitChatPath,
  readChatReasoning,
  takeStructuredReasoning,
} from "../wire/conversation-text.ts";
import { hasChoiceFinishReason, hasConversationCompletion, reportsError } from "../wire/finish.ts";
import { copyExact, parseProviderJson } from "../wire/json.ts";
import {
  SSEParser,
  STREAM_TERMINAL_BUFFER_BYTES,
  createTerminalBuffer,
  encodeSSE,
  hasChatToolDelta,
  hasSseSubstantiveContent,
} from "../wire/sse.ts";
import { ModelError, optionalObject } from "../../values/errors.ts";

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

export type StreamTextReviewOptions = {
  requestId: string;
  model: string;
  reasoningPath?: readonly string[] | undefined;
  candidates?: number | undefined;
};

export type AuditEntry<D extends TextReviewDecision> = D["audit"][number];

type ObjectValue = Record<string, unknown>;
type ContentProtocol = Exclude<ReviewedOperation, "responses">;
type Render = (text: string) => Uint8Array;
type Lane = { render: Render; end?: number; atomic: boolean };
type Queued =
  | (ReviewedFrame & { completion: boolean; onCommit: boolean; bytes: number })
  | { lane: Lane; onCommit: boolean };

const MODERATED_SUFFIX_BYTES = STREAM_TERMINAL_BUFFER_BYTES;
const MAX_TEXT_PARTS = 16_384;

function createConversationStreamReview<D extends TextReviewDecision>(
  protocol: ContentProtocol,
  openSession: () => TextReviewSession<D>,
  { requestId, model, reasoningPath }: StreamTextReviewOptions,
  index = 0,
): StreamTextReview<D> {
  const lanes: Lane[] = [];
  const pending: Queued[] = [];
  const messageLanes = new Map<number, Lane>();
  const heldAudio: Uint8Array[] = [];
  const heldChatAnnotations: Uint8Array[] = [];
  const heldThinkingBlocks: Uint8Array[] = [];
  const structuredReasoningTexts: string[] = [];
  const thoughts = createThoughtReview(openSession);
  const sideAudit: AuditEntry<D>[] = [];
  let session: TextReviewSession<D> | undefined;
  let citationSession: TextReviewSession<D> | undefined;
  let blockedSide: D | undefined;
  let tailLane: Lane | undefined;
  let chatField: "content" | "parts" | "refusal" | "transcript" | undefined;
  const customReasoningPath = customChatReasoningPath(reasoningPath);
  let pendingBytes = 0;
  let sourceText = "";
  let sourceBytes = 0;
  let approvedText = "";
  let approvedBytes = 0;
  let chatSourceContent = "";
  let chatApprovedContent = "";
  let deliveredChars = 0;
  let heldTextBytes = 0;
  let highestMessageIndex = -1;
  let identity: ObjectValue | undefined;
  let notice = "";

  function assertBudget(): void {
    if (
      sourceBytes > MODERATED_SUFFIX_BYTES ||
      pendingBytes + heldTextBytes > MODERATED_SUFFIX_BYTES
    )
      throw new ModelError(502, "stream_interrupted", "Moderated stream suffix exceeds limit");
  }

  function hold(entry: Queued, bytes: number): void {
    pending.push(entry);
    pendingBytes += bytes;
    assertBudget();
  }

  function holdAudio(chunk: Uint8Array): void {
    heldAudio.push(chunk);
    pendingBytes += chunk.byteLength;
    assertBudget();
  }

  function closeLane(lane: Lane | undefined, onCommit = false): void {
    if (!lane || lane.end !== undefined) return;
    lane.end = sourceText.length;
    hold({ lane, onCommit }, 32);
  }

  function laneFor(index: number | undefined, render: Render, atomic: boolean): Lane {
    const existing = index === undefined ? tailLane : messageLanes.get(index);
    if (existing) return existing;
    if (lanes.length >= MAX_TEXT_PARTS)
      throw new ModelError(502, "stream_interrupted", "Moderated stream has too many text parts");
    const lane = { render, atomic };
    lanes.push(lane);
    if (index === undefined) tailLane = lane;
    else messageLanes.set(index, lane);
    return lane;
  }

  function addApproved(text: string): void {
    approvedText += text;
    const bytes = Buffer.byteLength(text);
    approvedBytes += bytes;
    heldTextBytes += bytes;
  }

  function readApproved(end: number): string {
    const boundary = Math.max(deliveredChars, scalarBoundary(approvedText, end));
    const text = approvedText.slice(deliveredChars, boundary);
    heldTextBytes -= Buffer.byteLength(text);
    deliveredChars = boundary;
    return text;
  }

  function releaseReady(output: ReviewedFrame[]): void {
    let count = 0;
    for (const entry of pending) {
      if (entry.onCommit) break;
      if ("lane" in entry) {
        const { end, render, atomic } = entry.lane;
        if (!session?.preservesTextPositions()) break;
        const available = Math.min(approvedText.length, end!);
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
    if (protocol === "gemini")
      return [geminiParts(identity ?? {}, { index }, { role: "model" }, [{ text: notice }])];
    const block = highestMessageIndex + 1;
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
    return [session, citationSession, ...thoughts.sessions()].filter((open) => open !== undefined);
  }

  return {
    async consume(chunk: Uint8Array, terminal: boolean) {
      const output: ReviewedFrame[] = [];
      let chars = 0;
      let blocked = false;
      let active: Lane | undefined;

      function publish(chunk: Uint8Array, hasText?: boolean, completion = false): void {
        const frame = { chunk, ...(hasText !== undefined ? { hasText } : {}) };
        if (terminal || completion || pending.length > 0) {
          const bytes = Math.max(chunk.byteLength, 32);
          hold({ ...frame, completion, onCommit: terminal || completion, bytes }, bytes);
        } else output.push(frame);
      }

      async function review(
        text: string,
        render: Render,
        index?: number,
        atomic = false,
      ): Promise<void> {
        if (!text.length) return;
        const lane = laneFor(index, render, atomic);
        lane.render = render;
        active = lane;
        chars += text.length;
        sourceText += text;
        sourceBytes += Buffer.byteLength(text);
        assertBudget();
        const decision = await (session ??= openSession()).push(text);
        blocked = decision.blocked;
        if (!blocked) addApproved(decision.emit);
      }

      async function reviewThought(key: string, text: string, render: Render): Promise<void> {
        if (!text) return;
        closeTail();
        chars += text.length;
        sourceBytes += Buffer.byteLength(text);
        assertBudget();
        const reviewed = await thoughts.push(key, text, render);
        blocked = reviewed.blocked;
        if (reviewed.chunk) publish(reviewed.chunk, true);
      }

      async function endThoughts(): Promise<boolean> {
        for (const chunk of await closeThoughts()) publish(chunk, true);
        blocked ||= blockedSide !== undefined;
        return blocked;
      }

      function result() {
        if (!blocked) {
          releaseReady(output);
          if (
            !terminal &&
            pending.length === 0 &&
            active &&
            active.end === undefined &&
            !active.atomic
          ) {
            const text = readApproved(approvedText.length);
            if (text) output.push({ chunk: active.render(text), hasText: true });
          }
          assertBudget();
        }
        return { output, chars, blocked };
      }

      function closeTail() {
        closeLane(tailLane, terminal);
        tailLane = undefined;
      }
      const events = new SSEParser(MODERATED_SUFFIX_BYTES).feed(chunk, true);
      if (events.length > 1)
        throw new ModelError(502, "invalid_upstream", "Expected one client stream event");
      const event = events[0];
      if (!event?.data || event.data === "[DONE]") {
        if (protocol !== "messages" && terminal) closeTail();
        publish(chunk, undefined, event?.data === "[DONE]");
        return result();
      }
      const received = optionalObject(parseProviderJson(event.data));
      const body = protocol === "messages" ? received : withSingleCandidate(received, index);
      if (body !== received)
        chunk = encodeSSE(body, event.event === "message" ? undefined : event.event);
      const kind = typeof body.type === "string" ? body.type : event.event;
      const completion =
        protocol === "completions"
          ? hasChoiceFinishReason(body)
          : hasConversationCompletion(protocol, body, kind);
      if (event.event === "error" || reportsError(body.error) || kind === "error") {
        publish(chunk, false);
        return result();
      }
      if (protocol === "messages") {
        const index = typeof body.index === "number" ? body.index : 0;
        const delta = optionalObject(body.delta);
        const block = optionalObject(body.content_block);
        if (kind === "content_block_start") {
          highestMessageIndex = Math.max(highestMessageIndex, index);
          thoughts.startRun();
          const text = typeof block.text === "string" ? block.text : "";
          const thinking =
            block.type === "thinking" && typeof block.thinking === "string" ? block.thinking : "";
          if (text || thinking || Array.isArray(block.citations)) {
            const safeBlock: ObjectValue = copyExact(block, { ...block });
            if (text) safeBlock.text = "";
            if (thinking) Object.assign(safeBlock, { thinking: "", signature: "" });
            if (Array.isArray(block.citations)) {
              const citations: unknown[] = [];
              for (const citation of block.citations)
                citations.push(await reviewCitation(citation));
              safeBlock.citations = citations;
            }
            blocked = blockedSide !== undefined;
            if (blocked) return result();
            publish(encodeSSE(copyExact(body, { ...body, content_block: safeBlock }), event.event));
            await review(text, (approved) => messagesText(index, approved), index);
            const thinkingDelta = (delta: ObjectValue) =>
              encodeSSE({ type: "content_block_delta", index, delta }, "content_block_delta");
            await reviewThought(String(index), thinking, (approved) =>
              thinkingDelta({ type: "thinking_delta", thinking: approved }),
            );
            if (thinking && block.signature && !blocked) {
              await endThoughts();
              if (thoughts.keepsSignature())
                publish(thinkingDelta({ type: "signature_delta", signature: block.signature }));
            }
          } else publish(chunk);
        } else if (
          kind === "content_block_delta" &&
          delta.type === "thinking_delta" &&
          typeof delta.thinking === "string"
        ) {
          await reviewThought(String(index), delta.thinking, (approved) =>
            encodeSSE(
              copyExact(body, {
                ...body,
                delta: copyExact(delta, { ...delta, thinking: approved }),
              }),
              event.event,
            ),
          );
        } else if (kind === "content_block_delta" && delta.type === "signature_delta") {
          await endThoughts();
          if (!blocked && thoughts.keepsSignature()) publish(chunk);
        } else if (kind === "content_block_delta" && delta.type === "citations_delta") {
          const citation = await reviewCitation(delta.citation);
          blocked = blockedSide !== undefined;
          if (blocked) return result();
          publish(
            encodeSSE(
              copyExact(body, { ...body, delta: copyExact(delta, { ...delta, citation }) }),
              event.event,
            ),
          );
        } else if (kind === "content_block_delta" && typeof delta.text === "string") {
          await review(
            delta.text,
            (approved) =>
              encodeSSE(
                copyExact(body, {
                  ...body,
                  delta: copyExact(delta, { ...delta, text: approved }),
                }),
                event.event,
              ),
            index,
          );
        } else {
          if (kind === "content_block_stop" || completion) if (await endThoughts()) return result();
          if (kind === "content_block_stop") closeLane(messageLanes.get(index), terminal);
          if (completion) for (const lane of messageLanes.values()) closeLane(lane, true);
          publish(chunk, undefined, completion);
        }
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
      if (protocol === "chat") {
        const source = singleCandidate(body.choices);
        const choice = withoutChoiceSourceText(source);
        const originalDelta = optionalObject(choice.delta);
        const { rest, structured, texts } = takeStructuredReasoning(originalDelta);
        const { annotations, ...remainingDelta } = rest;
        const withheld = annotations !== undefined || structured !== undefined;
        const delta = withheld ? copyExact(originalDelta, remainingDelta) : originalDelta;
        if (structured !== undefined) {
          choice.delta = delta;
          const frame = chatDelta(body, choice, structured);
          heldThinkingBlocks.push(frame);
          structuredReasoningTexts.push(...texts);
          pendingBytes += frame.byteLength;
          assertBudget();
        }
        if (annotations !== undefined) {
          choice.delta = delta;
          if (Array.isArray(annotations) && annotations.length) {
            const reviewed: unknown[] = [];
            for (const raw of annotations) {
              const annotation = optionalObject(raw);
              const citation = optionalObject(annotation.url_citation);
              if (annotation.type === "url_citation" && typeof citation.title === "string") {
                const approved = optionalObject(await reviewCitation(citation, "title"));
                if (blockedSide) return { chars: 0, blocked: true, output: [] };
                reviewed.push(mapChatCitationTitle(annotation, () => String(approved.title ?? "")));
              } else reviewed.push(raw);
            }
            const annotationFrame = chatDelta(body, choice, { annotations: reviewed });
            heldChatAnnotations.push(annotationFrame);
            pendingBytes += annotationFrame.byteLength;
            assertBudget();
          }
        }
        identity ??= typeof body.id === "string" ? body : undefined;
        const boundary = hasChatToolDelta(delta);
        const usage = body.usage !== null && body.usage !== undefined;
        const reasoning =
          typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
        const customReasoning = customReasoningPath
          ? (readChatReasoning(delta, customReasoningPath) ?? "")
          : "";
        const refusal = typeof delta.refusal === "string" ? delta.refusal : "";
        const audio = optionalObject(delta.audio);
        const transcript = typeof audio.transcript === "string" ? audio.transcript : "";
        const sound = typeof audio.data === "string" ? audio.data : "";
        if (
          typeof delta.content !== "string" &&
          !Array.isArray(delta.content) &&
          !reasoning &&
          !customReasoning &&
          !refusal &&
          !transcript &&
          !sound
        ) {
          if (completion || terminal || boundary) {
            if (await endThoughts()) return result();
            closeTail();
          }
          if (!withheld || Object.keys(delta).length || completion || terminal || usage) {
            publish(
              source.logprobs || source.message || withheld
                ? encodeSSE(copyExact(body, { ...body, choices: [choice] }))
                : chunk,
              undefined,
              completion,
            );
          }
        } else {
          let remaining: ObjectValue = copyExact(delta, { ...delta });
          delete remaining.content;
          if (reasoning) delete remaining.reasoning_content;
          if (customReasoning && customReasoningPath)
            remaining = omitChatPath(remaining, customReasoningPath);
          if (refusal) delete remaining.refusal;
          if (remaining.role !== undefined) {
            publish(chatDelta(body, choice, { role: remaining.role }), false);
            delete remaining.role;
          }
          if (transcript || sound) {
            const { transcript: _transcript, data: _data, ...details } = audio;
            delete remaining.audio;
            if (Object.keys(details).length)
              publish(chatDelta(body, choice, { audio: copyExact(audio, details) }), false);
            if (sound) holdAudio(chatDelta(body, choice, { audio: { data: sound } }));
          }
          const reviewField = async (field: typeof chatField, text: string, render: Render) => {
            if (!text) return;
            if (await endThoughts()) return;
            if (chatField !== field) closeTail();
            chatField = field;
            if (field === "content" || field === "parts") {
              chatSourceContent += text;
              await review(text, (approved) => {
                chatApprovedContent += approved;
                return render(approved);
              });
            } else await review(text, render);
          };
          await reviewThought("reasoning_content", reasoning, (approved) =>
            chatDelta(body, choice, { reasoning_content: approved }),
          );
          if (blocked) return result();
          if (customReasoningPath)
            await reviewThought("custom", customReasoning, (approved) =>
              chatDelta(body, choice, nestChatPath(customReasoningPath, approved)),
            );
          if (blocked) return result();
          if (typeof delta.content === "string") {
            await reviewField("content", delta.content, (approved) =>
              chatDelta(body, choice, { content: approved }),
            );
          } else if (Array.isArray(delta.content)) {
            for (const raw of delta.content) {
              const part = optionalObject(raw);
              if (typeof part.text === "string" && part.text) {
                await reviewField("parts", part.text, (approved) =>
                  chatDelta(body, choice, {
                    content: [copyExact(part, { ...part, text: approved })],
                  }),
                );
                if (blocked) return result();
              } else {
                if (await endThoughts()) return result();
                closeTail();
                publish(chatDelta(body, choice, { content: [raw] }));
              }
            }
          }
          if (blocked) return result();
          await reviewField("refusal", refusal, (approved) =>
            chatDelta(body, choice, { refusal: approved }),
          );
          if (blocked) return result();
          await reviewField("transcript", transcript, (approved) =>
            chatDelta(body, choice, { audio: { transcript: approved } }),
          );
          if (blocked) return result();
          if (completion || terminal || boundary) {
            if (await endThoughts()) return result();
            closeTail();
          }
          if (Object.keys(remaining).length || completion || usage) {
            const residual = copyExact(choice, { ...choice, delta: remaining });
            publish(
              encodeSSE(copyExact(body, { ...body, choices: [residual] })),
              undefined,
              completion,
            );
          }
        }
        return result();
      }

      identity ??= body;
      const candidate = singleCandidate(body.candidates);
      const content = optionalObject(candidate.content);
      const parts = Array.isArray(content.parts) ? content.parts : [];
      const includesText = parts.some((raw) => typeof optionalObject(raw).text === "string");
      if (!includesText) {
        if (parts.length || terminal || completion) {
          if (await endThoughts()) return result();
          closeTail();
        }
        const candidates = [withoutGeminiSourceText(candidate)];
        publish(
          Array.isArray(body.candidates) && body.candidates.length > 0
            ? encodeSSE(copyExact(body, { ...body, candidates }))
            : chunk,
          undefined,
          completion,
        );
        return result();
      }
      for (const raw of parts) {
        const part = optionalObject(raw);
        const hasMetadata = Object.keys(part).some((key) => key !== "text");
        if (part.text === "" && !hasMetadata) continue;
        if (part.thought === true && typeof part.text === "string") {
          const { rest, signature } = takeThoughtSignature(part);
          await reviewThought("thought", part.text, (approved) =>
            geminiParts(body, candidate, content, [copyExact(part, { ...rest, text: approved })]),
          );
          if (blocked) return result();
          if (!signature) continue;
          if (await endThoughts()) return result();
          if (thoughts.keepsSignature())
            publish(
              geminiParts(body, candidate, content, [
                copyExact(part, { ...rest, text: "", ...signature }),
              ]),
            );
          thoughts.startRun();
          continue;
        }
        if (await endThoughts()) return result();
        if (typeof part.text === "string" && part.text.length > 0) {
          if (hasMetadata) closeTail();
          await review(
            part.text,
            (approved) =>
              geminiParts(body, candidate, content, [copyExact(part, { ...part, text: approved })]),
            undefined,
            hasMetadata,
          );
          if (blocked) return result();
          if (hasMetadata) closeTail();
        } else {
          closeTail();
          publish(geminiParts(body, candidate, content, [raw]));
        }
      }
      if (completion || terminal) {
        if (await endThoughts()) return result();
        closeTail();
      }
      if (completion || body.usageMetadata !== undefined) {
        const residual = withoutGeminiSourceText(candidate);
        delete residual.content;
        publish(
          encodeSSE(copyExact(body, { ...body, candidates: [residual] })),
          undefined,
          completion,
        );
      }
      return result();
    },
    isBlocked(): boolean {
      return blockedSide !== undefined || openSessions().some((open) => open.isBlocked());
    },
    async cancelPending(): Promise<void> {
      await Promise.all(openSessions().map((open) => open.cancelPending()));
    },
    async finalize(): Promise<D> {
      if (!blockedSide)
        for (const chunk of await closeThoughts())
          hold(
            { chunk, completion: false, onCommit: true, bytes: chunk.byteLength },
            chunk.byteLength,
          );
      if (blockedSide) {
        const reviewed = (await session?.finalize())?.audit ?? [];
        return { ...blockedSide, audit: [...reviewed, ...sideAudit] };
      }
      const decision = await (session ??= openSession()).finalize();
      const result = { ...decision, audit: [...decision.audit, ...sideAudit] };
      if (result.blocked) return result;
      if (!lanes.length) notice = result.emit;
      else {
        addApproved(result.emit);
        assertBudget();
        for (const lane of lanes) closeLane(lane);
      }
      return result;
    },
    holdTerminal: undefined,
    prepareTerminal() {
      const result = createTerminalBuffer(MODERATED_SUFFIX_BYTES);
      const offset = session?.preservesTextPositions()
        ? (position: number) => position
        : textBoundaryMap(sourceText, approvedText);
      let audio = sourceText === approvedText ? heldAudio : [];
      let annotations = heldChatAnnotations;
      let thinkingBlocks = heldThinkingBlocks;
      for (const entry of pending) {
        if ("lane" in entry) {
          const text = readApproved(offset(entry.lane.end!));
          if (text || entry.lane.atomic) result.push(entry.lane.render(text));
        } else {
          if (entry.completion) {
            if (notice) result.push(...noticeFrames());
            notice = "";
            if (chatSourceContent === chatApprovedContent) result.push(...annotations);
            if (thoughts.approves(structuredReasoningTexts)) result.push(...thinkingBlocks);
            result.push(...audio);
            thinkingBlocks = [];
            annotations = [];
            audio = [];
          }
          result.push(entry.chunk);
        }
      }
      if (notice) result.push(...noticeFrames());
      result.push(...audio);
      return result;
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
  function hasOutput(chunk: Uint8Array) {
    const event = new SSEParser(chunk.byteLength).feed(chunk, true)[0];
    if (!event?.data || event.data === "[DONE]") return false;
    if (operation === "completions" || operation === "responses") {
      const body = optionalObject(parseProviderJson(event.data));
      if (operation === "completions") return hasGeneratedResponseOutput(body, operation);
      if (body.response)
        return hasGeneratedResponseOutput(optionalObject(body.response), operation);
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
