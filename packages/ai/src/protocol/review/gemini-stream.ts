import { optionalObject } from "../../values/errors.ts";
import { copyExact } from "../wire/json.ts";
import { encodeSSE } from "../wire/sse.ts";
import { geminiParts, singleCandidate } from "./frames.ts";
import type { ConversationReviewStep } from "./lane-buffer.ts";
import { takeThoughtSignature, withoutGeminiSourceText } from "./response.ts";

export async function consumeGeminiStreamFrame(step: ConversationReviewStep): Promise<void> {
  const { body, terminal, completion } = step;
  step.setIdentity(body);
  const candidate = singleCandidate(body.candidates);
  const content = optionalObject(candidate.content);
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const includesText = parts.some((raw) => typeof optionalObject(raw).text === "string");
  if (!includesText) {
    if (parts.length || terminal || completion) {
      if (await step.endThoughts()) return;
      step.closeTail();
    }
    const candidates = [withoutGeminiSourceText(candidate)];
    step.publish(
      Array.isArray(body.candidates) && body.candidates.length > 0
        ? encodeSSE(copyExact(body, { ...body, candidates }))
        : step.chunk,
      undefined,
      completion,
    );
    return;
  }
  for (const raw of parts) {
    const part = optionalObject(raw);
    const hasMetadata = Object.keys(part).some((key) => key !== "text");
    if (part.text === "" && !hasMetadata) continue;
    if (part.thought === true && typeof part.text === "string") {
      const { rest, signature } = takeThoughtSignature(part);
      if (
        await step.reviewThought("thought", part.text, (approved) =>
          geminiParts(body, candidate, content, [copyExact(part, { ...rest, text: approved })]),
        )
      ) {
        return;
      }
      if (!signature) continue;
      if (await step.endThoughts()) return;
      if (step.keepsThoughtSignature()) {
        step.publish(
          geminiParts(body, candidate, content, [
            copyExact(part, { ...rest, text: "", ...signature }),
          ]),
        );
      }
      step.startThoughtRun();
      continue;
    }
    if (await step.endThoughts()) return;
    if (typeof part.text === "string" && part.text.length > 0) {
      if (hasMetadata) step.closeTail();
      if (
        await step.review(
          part.text,
          (approved) =>
            geminiParts(body, candidate, content, [copyExact(part, { ...part, text: approved })]),
          undefined,
          hasMetadata,
        )
      ) {
        return;
      }
      if (hasMetadata) step.closeTail();
    } else {
      step.closeTail();
      step.publish(geminiParts(body, candidate, content, [raw]));
    }
  }
  if (completion || terminal) {
    if (await step.endThoughts()) return;
    step.closeTail();
  }
  if (completion || body.usageMetadata !== undefined) {
    const residual = withoutGeminiSourceText(candidate);
    delete residual.content;
    step.publish(
      encodeSSE(copyExact(body, { ...body, candidates: [residual] })),
      undefined,
      completion,
    );
  }
}
