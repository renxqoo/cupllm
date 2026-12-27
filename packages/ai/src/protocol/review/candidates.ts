import { ModelError, optionalObject } from "../../values/errors.ts";
import { splitCandidates } from "../wire/candidates.ts";
import { hasChoiceFinishReason, hasConversationCompletion, reportsError } from "../wire/finish.ts";
import { parseProviderJson } from "../wire/json.ts";
import { SSEParser, createTerminalBuffer, encodeSSE } from "../wire/sse.ts";
import type { ReviewedFrame, StreamTextReview, TextReviewDecision } from "./stream.ts";

type CandidateOperation = "chat" | "completions" | "gemini";

export function createCandidateStreamReview<D extends TextReviewDecision>(
  operation: CandidateOperation,
  maxBytes: number,
  open: (candidate: number) => StreamTextReview<D>,
): StreamTextReview<D> {
  const reviews = new Map<number, StreamTextReview<D>>();
  const trailer: Uint8Array[] = [];
  let finishing = false;

  function reviewFor(candidate: number): StreamTextReview<D> {
    let review = reviews.get(candidate);
    if (!review) {
      review = open(candidate);
      reviews.set(candidate, review);
    }
    return review;
  }

  function ordered(): StreamTextReview<D>[] {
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
      const events = new SSEParser(maxBytes).feed(chunk, true);
      if (events.length > 1)
        throw new ModelError(502, "invalid_upstream", "Expected one client stream event");
      const event = events[0];
      const body =
        event?.data && event.data !== "[DONE]"
          ? optionalObject(parseProviderJson(event.data))
          : undefined;
      const parts = body && !reportsError(body.error) ? splitCandidates(body, operation) : [];
      if (!parts.length) {
        if (!terminal && !finishing) return reviewFor(0).consume(chunk, false);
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
        const name = event!.event === "message" ? undefined : event!.event;
        const result = await reviewFor(part.index).consume(encodeSSE(part.body, name), terminal);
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
