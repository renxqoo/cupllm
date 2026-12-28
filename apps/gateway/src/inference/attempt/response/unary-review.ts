import {
  extractResponseText,
  joinCandidates,
  replaceResponseText,
  reviewedSections,
  splitCandidates,
  type ReviewedOperation,
} from "@gateway/ai";
import type { RequestFailure } from "../../../error-response.ts";
import type { DispatchCandidate } from "../../../routing.ts";
import type { GatewayDeps, RequestContext } from "../../types.ts";

type SectionReview = {
  readonly approved: string;
  readonly block?: RequestFailure;
};

type UnaryReviewScope = {
  readonly deps: GatewayDeps;
  readonly ctx: RequestContext;
  readonly candidate: DispatchCandidate;
  readonly operation: ReviewedOperation;
  readonly reasoningPath: readonly string[] | undefined;
  readonly signal: AbortSignal;
};

async function reviewText(scope: UnaryReviewScope, text: string): Promise<SectionReview> {
  const { deps, ctx, candidate, operation, signal } = scope;
  const checked = deps.piiGuard.inspect(text);
  if (checked.action === "blocked") {
    const message = `Response blocked by PII guard policy (${checked.findings[0]?.rule ?? "pii_detected"})`;
    return { approved: text, block: { status: 400, code: "content_blocked", message } };
  }
  const approved = checked.text;
  if (!deps.moderationWebhook || !approved) return { approved };
  const decision = await deps.moderationWebhook.check(
    {
      request_id: ctx.requestId,
      stage: "response",
      model: candidate.model.publicId,
      operation,
      organization_id: ctx.apiKey.organizationId,
      text: approved,
    },
    signal,
  );
  if (decision.action === "block") {
    const { http_status: status, rule_code: code, message } = decision;
    return { approved, block: { status, code, message } };
  }
  return { approved: decision.action === "redact" ? decision.text : approved };
}

async function reviewAnswer(
  scope: UnaryReviewScope,
  answer: Record<string, unknown>,
): Promise<{ body: Record<string, unknown>; modified: boolean; block?: RequestFailure }> {
  const { operation, reasoningPath, ctx } = scope;
  const sections = reviewedSections
    .map((section) => ({
      section,
      text: extractResponseText(answer, operation, section, reasoningPath),
    }))
    .filter(({ text }) => text.length > 0);
  const reviews = await Promise.all(sections.map(({ text }) => reviewText(scope, text)));
  const block = reviews.find((review) => review.block)?.block;
  if (block) return { body: answer, modified: false, block };
  let body = answer;
  for (const [index, { section, text }] of sections.entries()) {
    const { approved } = reviews[index]!;
    if (approved !== text) {
      body = replaceResponseText(
        body,
        operation,
        section,
        text,
        approved,
        ctx.requestId,
        reasoningPath,
      );
    }
  }
  return { body, modified: body !== answer };
}

export async function reviewUnaryAnswer(
  input: UnaryReviewScope & { readonly clientJson: Record<string, unknown> },
): Promise<{
  readonly body: Record<string, unknown>;
  readonly modified: boolean;
  readonly blocked?: RequestFailure | undefined;
}> {
  const { operation, clientJson } = input;
  const parts = splitCandidates(clientJson, operation).map(({ body }) => body);
  const several = parts.length > 1;
  const reviews = await Promise.all(
    (several ? parts : [clientJson]).map((body) => reviewAnswer(input, body)),
  );
  const blocked = reviews.find((review) => review.block)?.block;
  if (blocked) {
    return { body: clientJson, modified: false, blocked };
  }
  if (!reviews.some((review) => review.modified)) {
    return { body: clientJson, modified: false };
  }
  const bodies = reviews.map((review) => review.body);
  return {
    body: several ? joinCandidates(clientJson, operation, bodies) : bodies[0]!,
    modified: true,
  };
}
