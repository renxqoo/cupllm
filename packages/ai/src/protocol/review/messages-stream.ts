import { optionalObject } from "../../values/errors.ts";
import { copyExact } from "../wire/json.ts";
import { encodeSSE } from "../wire/sse.ts";
import { messagesText } from "./frames.ts";
import type { ConversationReviewStep } from "./lane-buffer.ts";

type ObjectValue = Record<string, unknown>;

export function createMessagesStreamReviewer() {
  let highestMessageIndex = -1;

  return {
    get highestIndex(): number {
      return highestMessageIndex;
    },
    async consume(step: ConversationReviewStep): Promise<void> {
      const { body, event, kind, completion } = step;
      const index = typeof body.index === "number" ? body.index : 0;
      const delta = optionalObject(body.delta);
      const block = optionalObject(body.content_block);
      if (kind === "content_block_start") {
        highestMessageIndex = Math.max(highestMessageIndex, index);
        step.startThoughtRun();
        const text = typeof block.text === "string" ? block.text : "";
        const thinking =
          block.type === "thinking" && typeof block.thinking === "string" ? block.thinking : "";
        if (text || thinking || Array.isArray(block.citations)) {
          const safeBlock: ObjectValue = copyExact(block, { ...block });
          if (text) safeBlock.text = "";
          if (thinking) Object.assign(safeBlock, { thinking: "", signature: "" });
          if (Array.isArray(block.citations)) {
            const citations: unknown[] = [];
            for (const citation of block.citations) {
              citations.push(await step.reviewCitation(citation));
            }
            safeBlock.citations = citations;
          }
          if (step.syncSideBlocked()) return;
          step.publish(
            encodeSSE(copyExact(body, { ...body, content_block: safeBlock }), event.event),
          );
          const textBlocked = await step.review(
            text,
            (approved) => messagesText(index, approved),
            index,
          );
          const thinkingDelta = (value: ObjectValue) =>
            encodeSSE({ type: "content_block_delta", index, delta: value }, "content_block_delta");
          const thoughtBlocked = await step.reviewThought(String(index), thinking, (approved) =>
            thinkingDelta({ type: "thinking_delta", thinking: approved }),
          );
          if (thinking && block.signature && !(textBlocked || thoughtBlocked)) {
            await step.endThoughts();
            if (step.keepsThoughtSignature()) {
              step.publish(thinkingDelta({ type: "signature_delta", signature: block.signature }));
            }
          }
        } else {
          step.publish(step.chunk);
        }
        return;
      }
      if (
        kind === "content_block_delta" &&
        delta.type === "thinking_delta" &&
        typeof delta.thinking === "string"
      ) {
        await step.reviewThought(String(index), delta.thinking, (approved) =>
          encodeSSE(
            copyExact(body, {
              ...body,
              delta: copyExact(delta, { ...delta, thinking: approved }),
            }),
            event.event,
          ),
        );
        return;
      }
      if (kind === "content_block_delta" && delta.type === "signature_delta") {
        if (!(await step.endThoughts()) && step.keepsThoughtSignature()) step.publish(step.chunk);
        return;
      }
      if (kind === "content_block_delta" && delta.type === "citations_delta") {
        const citation = await step.reviewCitation(delta.citation);
        if (step.syncSideBlocked()) return;
        step.publish(
          encodeSSE(
            copyExact(body, { ...body, delta: copyExact(delta, { ...delta, citation }) }),
            event.event,
          ),
        );
        return;
      }
      if (kind === "content_block_delta" && typeof delta.text === "string") {
        await step.review(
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
        return;
      }
      if (kind === "content_block_stop" || completion) {
        if (await step.endThoughts()) return;
      }
      if (kind === "content_block_stop") step.closeMessageLane(index);
      if (completion) step.closeAllMessageLanes();
      step.publish(step.chunk, undefined, completion);
    },
  };
}
