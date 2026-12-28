import { optionalObject } from "../../values/errors.ts";
import { mapChatCitationTitle } from "../chat/citations.ts";
import {
  customChatReasoningPath,
  nestChatPath,
  omitChatPath,
  readChatReasoning,
  takeStructuredReasoning,
} from "../wire/conversation-text.ts";
import { copyExact } from "../wire/json.ts";
import { encodeSSE, hasChatToolDelta } from "../wire/sse.ts";
import { chatDelta, singleCandidate, withoutChoiceSourceText } from "./frames.ts";
import type { ConversationReviewStep, Render } from "./lane-buffer.ts";

type ObjectValue = Record<string, unknown>;
type ChatField = "content" | "parts" | "refusal" | "transcript";

function createTextEqualityTracker() {
  let sourceTail = "";
  let approvedTail = "";
  let diverged = false;
  function compact() {
    if (diverged || !sourceTail.length || !approvedTail.length) return;
    const n = Math.min(sourceTail.length, approvedTail.length);
    const srcPrefix = n === sourceTail.length ? sourceTail : sourceTail.slice(0, n);
    const appPrefix = n === approvedTail.length ? approvedTail : approvedTail.slice(0, n);
    if (srcPrefix !== appPrefix) {
      diverged = true;
      sourceTail = "";
      approvedTail = "";
      return;
    }
    sourceTail = n === sourceTail.length ? "" : sourceTail.slice(n);
    approvedTail = n === approvedTail.length ? "" : approvedTail.slice(n);
  }
  return {
    addSource(text: string) {
      if (diverged || !text) return;
      sourceTail = sourceTail ? sourceTail + text : text;
      compact();
    },
    addApproved(text: string) {
      if (diverged || !text) return;
      approvedTail = approvedTail ? approvedTail + text : text;
      compact();
    },
    isEqual(): boolean {
      return !diverged && sourceTail.length === 0 && approvedTail.length === 0;
    },
  };
}

function hasOtherKeys(obj: ObjectValue, excluded: string): boolean {
  for (const key in obj) {
    if (key !== excluded && Object.hasOwn(obj, key)) return true;
  }
  return false;
}

function hasAnyOwnKey(obj: ObjectValue): boolean {
  for (const key in obj) {
    if (Object.hasOwn(obj, key)) return true;
  }
  return false;
}

export function createChatStreamReviewer(reasoningPath?: readonly string[]) {
  const heldAudio: Uint8Array[] = [];
  const heldChatAnnotations: Uint8Array[] = [];
  const heldThinkingBlocks: Uint8Array[] = [];
  const structuredReasoningTexts: string[] = [];
  const customReasoningPath = customChatReasoningPath(reasoningPath);
  let chatField: ChatField | undefined;
  const contentEquality = createTextEqualityTracker();

  return {
    async consume(step: ConversationReviewStep): Promise<void> {
      const { body, terminal, completion } = step;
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
        step.reservePending(frame.byteLength);
      }
      if (annotations !== undefined) {
        choice.delta = delta;
        if (Array.isArray(annotations) && annotations.length) {
          const reviewed: unknown[] = [];
          for (const raw of annotations) {
            const annotation = optionalObject(raw);
            const citation = optionalObject(annotation.url_citation);
            if (annotation.type === "url_citation" && typeof citation.title === "string") {
              const approved = optionalObject(await step.reviewCitation(citation, "title"));
              if (step.syncSideBlocked()) return;
              reviewed.push(mapChatCitationTitle(annotation, () => String(approved.title ?? "")));
            } else {
              reviewed.push(raw);
            }
          }
          const annotationFrame = chatDelta(body, choice, { annotations: reviewed });
          heldChatAnnotations.push(annotationFrame);
          step.reservePending(annotationFrame.byteLength);
        }
      }
      if (typeof body.id === "string") step.setIdentity(body);
      const boundary = hasChatToolDelta(delta);
      const usage = body.usage !== null && body.usage !== undefined;
      const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
      const customReasoning = customReasoningPath
        ? (readChatReasoning(delta, customReasoningPath) ?? "")
        : "";
      const refusal = typeof delta.refusal === "string" ? delta.refusal : "";
      const rawAudio = delta.audio;
      const audio =
        rawAudio !== null && typeof rawAudio === "object" && !Array.isArray(rawAudio)
          ? (rawAudio as ObjectValue)
          : undefined;
      const transcript = audio && typeof audio.transcript === "string" ? audio.transcript : "";
      const sound = audio && typeof audio.data === "string" ? audio.data : "";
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
          if (await step.endThoughts()) return;
          step.closeTail();
        }
        if (!withheld || hasAnyOwnKey(delta) || completion || terminal || usage) {
          step.publish(
            source.logprobs || source.message || withheld
              ? encodeSSE(copyExact(body, { ...body, choices: [choice] }))
              : step.chunk,
            undefined,
            completion,
          );
        }
        return;
      }

      const contentOnly =
        typeof delta.content === "string" &&
        !reasoning &&
        !customReasoning &&
        !refusal &&
        !transcript &&
        !sound &&
        !hasOtherKeys(delta, "content");

      let remaining: ObjectValue | undefined;
      if (!contentOnly) {
        remaining = copyExact(delta, { ...delta });
        delete remaining.content;
        if (reasoning) delete remaining.reasoning_content;
        if (customReasoning && customReasoningPath) {
          remaining = omitChatPath(remaining, customReasoningPath);
        }
        if (refusal) delete remaining.refusal;
        if (remaining.role !== undefined) {
          step.publish(chatDelta(body, choice, { role: remaining.role }), false);
          delete remaining.role;
        }
        if ((transcript || sound) && audio) {
          const { transcript: _transcript, data: _data, ...details } = audio;
          delete remaining.audio;
          if (hasAnyOwnKey(details)) {
            step.publish(chatDelta(body, choice, { audio: copyExact(audio, details) }), false);
          }
          if (sound) {
            const frame = chatDelta(body, choice, { audio: { data: sound } });
            heldAudio.push(frame);
            step.reservePending(frame.byteLength);
          }
        }
      }

      const reviewField = async (
        field: ChatField,
        text: string,
        render: Render,
      ): Promise<boolean> => {
        if (!text) return false;
        if (await step.endThoughts()) return true;
        if (chatField !== field) step.closeTail();
        chatField = field;
        if (field === "content" || field === "parts") {
          contentEquality.addSource(text);
          return step.review(text, (approved) => {
            contentEquality.addApproved(approved);
            return render(approved);
          });
        }
        return step.review(text, render);
      };

      if (
        reasoning &&
        (await step.reviewThought("reasoning_content", reasoning, (approved) =>
          chatDelta(body, choice, { reasoning_content: approved }),
        ))
      ) {
        return;
      }
      if (
        customReasoningPath &&
        customReasoning &&
        (await step.reviewThought("custom", customReasoning, (approved) =>
          chatDelta(body, choice, nestChatPath(customReasoningPath, approved)),
        ))
      ) {
        return;
      }
      if (typeof delta.content === "string") {
        if (
          await reviewField("content", delta.content, (approved) =>
            chatDelta(body, choice, { content: approved }),
          )
        ) {
          return;
        }
      } else if (Array.isArray(delta.content)) {
        for (const raw of delta.content) {
          const part = optionalObject(raw);
          if (typeof part.text === "string" && part.text) {
            if (
              await reviewField("parts", part.text, (approved) =>
                chatDelta(body, choice, {
                  content: [copyExact(part, { ...part, text: approved })],
                }),
              )
            ) {
              return;
            }
          } else {
            if (await step.endThoughts()) return;
            step.closeTail();
            step.publish(chatDelta(body, choice, { content: [raw] }));
          }
        }
      }
      if (
        refusal &&
        (await reviewField("refusal", refusal, (approved) =>
          chatDelta(body, choice, { refusal: approved }),
        ))
      ) {
        return;
      }
      if (
        transcript &&
        (await reviewField("transcript", transcript, (approved) =>
          chatDelta(body, choice, { audio: { transcript: approved } }),
        ))
      ) {
        return;
      }
      if (completion || terminal || boundary) {
        if (await step.endThoughts()) return;
        step.closeTail();
      }
      if ((remaining && hasAnyOwnKey(remaining)) || completion || usage) {
        const residual = copyExact(choice, { ...choice, delta: remaining ?? {} });
        step.publish(
          encodeSSE(copyExact(body, { ...body, choices: [residual] })),
          undefined,
          completion,
        );
      }
    },
    createTerminalFlusher(
      textUnchanged: boolean,
      approvesStructured: (texts: readonly string[]) => boolean,
    ) {
      let audio = textUnchanged ? heldAudio : [];
      let annotations = heldChatAnnotations;
      let thinkingBlocks = heldThinkingBlocks;
      return {
        onCompletion(push: (...chunks: Uint8Array[]) => void) {
          if (contentEquality.isEqual()) push(...annotations);
          if (approvesStructured(structuredReasoningTexts)) push(...thinkingBlocks);
          push(...audio);
          thinkingBlocks = [];
          annotations = [];
          audio = [];
        },
        onFinish(push: (...chunks: Uint8Array[]) => void) {
          push(...audio);
        },
      };
    },
  };
}
