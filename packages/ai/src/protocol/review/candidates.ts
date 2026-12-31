import { ModelError, optionalObject } from "../../values/errors.ts";
import { splitCandidates } from "../wire/candidates.ts";
import { hasChoiceFinishReason, hasConversationCompletion, reportsError } from "../wire/finish.ts";
import { parseProviderJson } from "../wire/json.ts";
import { SSEParser, createTerminalBuffer } from "../wire/sse.ts";
import type {
  InternalConversationStreamReview,
  ReviewedFrame,
  StreamTextReview,
  TextReviewDecision,
} from "./lane-buffer.ts";

type CandidateOperation = "chat" | "completions" | "gemini";

export function createCandidateStreamReview<D extends TextReviewDecision>(
  operation: CandidateOperation,
  maxBytes: number,
  open: (candidate: number) => InternalConversationStreamReview<D>,
): StreamTextReview<D> {
  const reviews = new Map<number, InternalConversationStreamReview<D>>();
  const sseParser = new SSEParser(maxBytes);
  const trailer: Uint8Array[] = [];
  let trailerBytes = 0;
  let finishing = false;

  function reviewFor(candidate: number): InternalConversationStreamReview<D> {
    let review = reviews.get(candidate);
    if (!review) {
      review = open(candidate);
      reviews.set(candidate, review);
    }
    return review;
  }

  function ordered(): InternalConversationStreamReview<D>[] {
    if (!reviews.size) reviewFor(0);
    return [...reviews].sort(([a], [b]) => a - b).map(([, review]) => review);
  }

  function finishes(body: Record<string, unknown>): boolean {
    return operation === "completions"
      ? hasChoiceFinishReason(body)
      : hasConversationCompletion(operation, body);
  }

  return {
    async consume(chunk, terminal) {
      sseParser.reset();
      const events = sseParser.feed(chunk, true);
      if (events.length > 1)
        throw new ModelError(502, "invalid_upstream", "Expected one client stream event");
      const event = events[0];
      const body =
        event?.data && event.data !== "[DONE]"
          ? optionalObject(parseProviderJson(event.data))
          : undefined;
      const parts = body && !reportsError(body.error) ? splitCandidates(body, operation) : [];
      if (!parts.length) {
        if (!terminal && !finishing)
          return reviewFor(0).consumeParsed(chunk, false, { event, body });
        trailerBytes += chunk.byteLength;
        if (trailerBytes > maxBytes) {
          throw new ModelError(
            502,
            "stream_interrupted",
            "Moderated response exceeds buffer limit",
          );
        }
        trailer.push(chunk);
        return { output: [], chars: 0, blocked: false };
      }
      const output: ReviewedFrame[] = [];
      let chars = 0;
      for (const [position, part] of parts.entries()) {
        if (position < parts.length - 1) {
          delete part.body.usageMetadata;
          if (part.body.usage) delete part.body.usage;
        }
        finishing ||= finishes(part.body);
        const partChunk = parts.length === 1 && part.body === body ? chunk : undefined;
        const result = await reviewFor(part.index).consumeParsed(partChunk, terminal, {
          event: event!,
          body: part.body,
        });
        output.push(...result.output);
        chars += result.chars;
        if (result.blocked) return { output, chars, blocked: true };
      }
      return { output, chars, blocked: false };
    },
    isBlocked: () => ordered().some((review) => review.isBlocked()),
    async cancelPending() {
      await Promise.all(ordered().map((review) => review.cancelPending()));
    },
    async finalize() {
      const decisions = await Promise.all(ordered().map((review) => review.finalize()));
      const decision = decisions.find(({ blocked }) => blocked) ?? decisions[0]!;
      return { ...decision, audit: decisions.flatMap(({ audit }) => audit) };
    },
    holdTerminal: undefined,
    prepareTerminal() {
      const result = createTerminalBuffer(maxBytes);
      for (const review of ordered()) result.push(...review.prepareTerminal());
      result.push(...trailer);
      return result;
    },
  };
}
