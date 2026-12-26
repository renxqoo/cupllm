import {
  createProviderRelayStream,
  estimateTokensFromPlaintext,
  isReviewedOperation,
  UpstreamStreamError,
  type PreparedUpstreamRequest,
  type ProviderStream,
} from "@gateway/ai";
import { ModelError, type Usage } from "@gateway/ai/values";
import { GatewayError, type FastUpstreamResult } from "@gateway/contracts";
import { buildRateLimitResponseHeaders } from "../../../rate-limit-headers.ts";
import type { DispatchCandidate } from "../../../routing.ts";
import type { RequestAccounting } from "../../accounting.ts";
import {
  droppedFieldsHeader,
  type AttemptResult,
  type GatewayDeps,
  type RequestContext,
} from "../../types.ts";
import { createStreamReadGuard } from "./stream-idle-wheel.ts";
import { createStreamResponsePolicy, PolicyBlockError } from "./stream-policy.ts";

import {
  endInterruptedRequest,
  endRequest,
  errorResponse,
  settleAnswer,
  type AttemptScope,
} from "../outcome.ts";

export type HandleStreamInput = {
  readonly deps: GatewayDeps;
  readonly ctx: RequestContext;
  readonly accounting: RequestAccounting;
  readonly candidate: DispatchCandidate;
  readonly primaryCandidate?: DispatchCandidate | undefined;
  readonly prepared: PreparedUpstreamRequest;
  readonly fastResult: FastUpstreamResult;
  readonly upstreamStatus: number;
  readonly attemptStartedAtMs: number;
  readonly abortUpstream?: ((reason: unknown) => void) | undefined;
};

export const EMPTY_BYTES = new Uint8Array(0);
const utf8Encoder = new TextEncoder();

export function resolveStreamUsage(input: {
  providerStream: ProviderStream;
  estimatedInputTokens: number;
  completedCleanly: boolean;
  deliveredAnyContent: boolean;
}): Usage {
  const { providerStream, estimatedInputTokens, completedCleanly, deliveredAnyContent } = input;
  let evidenceUsage: Usage | undefined;
  let outputFloor = 0n;
  try {
    const evidence = providerStream.billingEvidence();
    evidenceUsage = evidence.usage;
    if (evidence.outputTokenFloor) outputFloor = BigInt(evidence.outputTokenFloor);
    if (
      completedCleanly &&
      evidence.finalOutputUsage &&
      evidenceUsage?.output_tokens !== undefined
    ) {
      return {
        ...evidenceUsage,
        input_tokens: evidenceUsage.input_tokens ?? String(Math.max(1, estimatedInputTokens)),
      };
    }
  } catch {
    evidenceUsage = undefined;
  }
  const targetStats = providerStream.targetOutput;
  const plaintextEstimate =
    targetStats.chunks > 0
      ? BigInt(estimateTokensFromPlaintext(targetStats.asciiChars, targetStats.nonAsciiChars))
      : 0n;
  const observedOut =
    evidenceUsage?.output_tokens !== undefined ? BigInt(evidenceUsage.output_tokens) : 0n;
  let finalOut = plaintextEstimate > observedOut ? plaintextEstimate : observedOut;
  if (outputFloor > finalOut) finalOut = outputFloor;
  const hasSubstantiveOutput =
    targetStats.asciiChars > 0 || targetStats.nonAsciiChars > 0 || providerStream.hasTargetOutput;
  if (deliveredAnyContent && hasSubstantiveOutput && finalOut === 0n) finalOut = 1n;
  return {
    ...evidenceUsage,
    input_tokens: evidenceUsage?.input_tokens ?? String(Math.max(1, estimatedInputTokens)),
    output_tokens: finalOut.toString(),
  };
}

export function extractStreamResponseId(body: Record<string, unknown> | undefined): string | null {
  if (!body) return null;
  if (typeof body.id === "string" && body.id.length > 0) return body.id;
  if (typeof body.responseId === "string" && body.responseId.length > 0) return body.responseId;
  const nestedMessage = body.message;
  if (nestedMessage && typeof nestedMessage === "object" && !Array.isArray(nestedMessage)) {
    const id = (nestedMessage as Record<string, unknown>).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  const nestedResponse = body.response;
  if (nestedResponse && typeof nestedResponse === "object" && !Array.isArray(nestedResponse)) {
    const id = (nestedResponse as Record<string, unknown>).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return null;
}

export function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return EMPTY_BYTES;
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function mapStreamRetryReason(error: unknown): {
  reason: "rate_limit" | "auth_error" | "upstream_5xx" | "stream_error";
  retryAfterMs?: number;
} {
  if (error instanceof UpstreamStreamError) {
    const rk = error.provider.retry_kind;
    if (rk === "rate_limit") {
      return {
        reason: "rate_limit",
        ...(error.provider.retry_after_ms !== undefined
          ? { retryAfterMs: error.provider.retry_after_ms }
          : {}),
      };
    }
    if (rk === "auth_error" || rk === "quota_depleted") return { reason: "auth_error" };
    return { reason: "upstream_5xx" };
  }
  return { reason: "stream_error" };
}

export function baseStreamHeaders(
  ctx: RequestContext,
  candidate: DispatchCandidate,
  droppedFields: readonly string[],
): Record<string, string> {
  return {
    "content-type": ctx.decoded.geminiStreamJsonArray
      ? "application/json; charset=utf-8"
      : "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-store",
    "x-content-type-options": "nosniff",
    "x-request-id": ctx.requestId,
    "x-gateway-channel": candidate.route.channel.name,
    ...droppedFieldsHeader(droppedFields),
    ...buildRateLimitResponseHeaders(ctx.admitted.rateLimit, false),
  };
}

function isTerminalClientError(error: unknown): boolean {
  if (error instanceof UpstreamStreamError) {
    return error.provider.retry_kind === "client_error";
  }
  return (
    error instanceof ModelError &&
    ((error.status >= 400 && error.status < 500) ||
      error.code.startsWith("moderation_") ||
      error.code.startsWith("policy_"))
  );
}

export async function handlePreFirstByteError(
  input: AttemptScope & { error: unknown; attemptStartedAtMs: number; fallbackMessage: string },
): Promise<AttemptResult> {
  const { error, accounting, attemptStartedAtMs, fallbackMessage } = input;
  if (accounting.isFinalized) throw error;
  const interrupted = await endInterruptedRequest(input, attemptStartedAtMs);
  if (interrupted) return { kind: "response", response: interrupted };
  if (isTerminalClientError(error)) {
    const status = error instanceof ModelError && error.status >= 400 ? error.status : 400;
    const code =
      error instanceof UpstreamStreamError && typeof error.provider.code === "string"
        ? error.provider.code
        : error instanceof ModelError
          ? error.code
          : "upstream_client_error";
    const message = error instanceof Error ? error.message : fallbackMessage;
    return {
      kind: "response",
      response: await endRequest(input, { status, code, message }, { attemptStartedAtMs }),
    };
  }
  const mapped = mapStreamRetryReason(error);
  return {
    kind: "retry",
    status: error instanceof ModelError ? error.status : 502,
    code: error instanceof ModelError ? error.code : "upstream_stream_error",
    message: error instanceof Error ? error.message : fallbackMessage,
    reason: mapped.reason,
    retryAfterMs: mapped.retryAfterMs,
  };
}

export function blockedAnswer(
  ctx: RequestContext,
  candidate: DispatchCandidate,
  error: PolicyBlockError,
): AttemptResult {
  const headers = { "x-gateway-channel": candidate.route.channel.name };
  return { kind: "response", response: errorResponse(ctx, error, headers) };
}

export async function handleRelayStream(input: HandleStreamInput): Promise<AttemptResult> {
  const { deps, ctx, candidate, prepared, fastResult, upstreamStatus, attemptStartedAtMs } = input;
  const { decoded } = ctx;
  const decoder = prepared.streamFraming.createDecoder();
  const relay = createProviderRelayStream(
    decoded.operation,
    prepared.usageDialect,
    prepared.mergedOverrides,
    upstreamStatus,
    decoded.candidates,
  );
  const headers = baseStreamHeaders(ctx, candidate, prepared.droppedFields);

  try {
    let bytes: Uint8Array;
    if (fastResult.fast) {
      if (fastResult.body.byteLength > deps.config.maxBodyBytes) {
        throw new GatewayError(
          502,
          "invalid_upstream",
          "Upstream stream exceeds configured size limit",
        );
      }
      bytes = fastResult.body;
    } else {
      const reader = fastResult.response.body?.getReader();
      if (!reader) {
        bytes = EMPTY_BYTES;
      } else {
        const parts: Uint8Array[] = [];
        let totalBytes = 0;
        const readGuard = createStreamReadGuard({
          reader,
          clientSignal: ctx.clientSignal,
          drainSignal: ctx.drainSignal,
          abortUpstream: input.abortUpstream,
        });
        try {
          for (;;) {
            const res = await readGuard.read(deps.config.streamIdleTimeoutMs);
            if (res.done) break;
            totalBytes += res.value.byteLength;
            if (totalBytes > deps.config.maxBodyBytes) {
              throw new GatewayError(
                502,
                "invalid_upstream",
                "Upstream stream exceeds configured size limit",
              );
            }
            parts.push(res.value);
          }
        } catch (err) {
          readGuard.dispose();
          await reader.cancel().catch(() => undefined);
          throw err;
        } finally {
          readGuard.dispose();
          try {
            reader.releaseLock();
          } catch {}
        }
        bytes = concatChunks(parts);
      }
    }

    const { events, error } = decoder.read(bytes, true);
    if (error) throw error;
    for (const event of events) {
      relay.observe(event);
    }
    relay.assertComplete(decoder.incomplete);
    const outChunks: Uint8Array[] = [];
    let policyError: PolicyBlockError | null = null;
    if (
      isReviewedOperation(decoded.operation) &&
      (deps.config.piiGuardMode !== "off" || deps.moderationWebhook !== null)
    ) {
      const policy = createStreamResponsePolicy({
        protocol: decoded.operation,
        candidates: decoded.candidates,
        piiGuard: deps.piiGuard,
        piiMode: deps.config.piiGuardMode,
        moderationWebhook: deps.moderationWebhook,
        requestId: ctx.requestId,
        organizationId: ctx.apiKey.organizationId,
        modelPublicId: candidate.model.publicId,
        chatReasoningPath: prepared.mergedOverrides.chatReasoningPath,
        maxBufferBytes: deps.config.maxBodyBytes,
      });
      try {
        for (let i = 0; i < events.length; i++) {
          const event = events[i]!;
          const rawChunk = event.wireBytes ?? utf8Encoder.encode(event.wire);
          const isTerminal = event.data === "[DONE]" || i === events.length - 1;
          for (const processed of await policy.consumeChunk(rawChunk, isTerminal)) {
            outChunks.push(processed);
          }
        }
        for (const flushed of await policy.finalize(ctx.clientSignal)) {
          outChunks.push(flushed);
        }
      } catch (err) {
        await policy.cancelPending().catch(() => undefined);
        if (err instanceof PolicyBlockError) {
          policyError = err;
        } else {
          throw err;
        }
      }
    } else {
      for (const event of events) {
        outChunks.push(event.wireBytes ?? utf8Encoder.encode(event.wire));
      }
    }
    const usage: Usage = {
      ...relay.media.usage,
      input_tokens: relay.media.usage?.input_tokens ?? String(decoded.estimatedInputTokens),
      output_tokens:
        relay.media.usage?.output_tokens ??
        (relay.outputStats.chunks > 0
          ? String(
              estimateTokensFromPlaintext(
                relay.outputStats.asciiChars,
                relay.outputStats.nonAsciiChars,
              ),
            )
          : "0"),
      ...(relay.media.imageCount !== undefined && relay.media.usage?.images === undefined
        ? { images: String(relay.media.imageCount) }
        : {}),
    };
    const latencyMs = performance.now() - attemptStartedAtMs;
    await settleAnswer({
      ...input,
      usage,
      usageConflict: relay.media.usageConflict,
      latencyMs,
      failure: policyError ?? undefined,
    });
    if (policyError) {
      return blockedAnswer(ctx, candidate, policyError);
    }
    return {
      kind: "response",
      response: new Response(concatChunks(outChunks) as BodyInit, { status: 200, headers }),
    };
  } catch (error) {
    return handlePreFirstByteError({
      ...input,
      error,
      fallbackMessage: "Upstream media stream error",
    });
  }
}
