import {
  createProviderRelayStream,
  encodeGeminiJsonArrayStream,
  isReviewedOperation,
  isStreamEnd,
  UpstreamStreamError,
  type PreparedUpstreamRequest,
  type ProviderStream,
  type SSEEvent,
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
  type SettleSuccessInput,
} from "../../types.ts";
import { estimateDeliveredOutput, requestedOutputLimit } from "../../usage-bounds.ts";
import { CLIENT_ABORTED } from "../../failures.ts";
import { DISCONNECT_GRACE_MS } from "../lifecycle.ts";
import { createStreamReadGuard } from "./stream-idle-wheel.ts";
import {
  brokenStreamFrame,
  classifyMidStreamError,
  flushReviewedAnswer,
  mapStreamRetryReason,
} from "./broken-stream.ts";
import {
  createStreamResponsePolicy,
  PolicyBlockError,
  type StreamResponsePolicy,
} from "./stream-policy.ts";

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

function reportsInput(providerStream: ProviderStream): boolean {
  try {
    return providerStream.billingEvidence().usage?.input_tokens !== undefined;
  } catch {
    return false;
  }
}

export function hasBillableEvidence(providerStream: ProviderStream): boolean {
  return providerStream.hasTargetOutput || reportsInput(providerStream);
}

function clientLeft(error: unknown): boolean {
  return error instanceof ModelError && error.code === CLIENT_ABORTED.code;
}

export type StreamAnswer = Pick<
  SettleSuccessInput,
  | "usage"
  | "usageConflict"
  | "adaptations"
  | "estimateOutput"
  | "measuredInput"
  | "reservedOutputTokens"
>;

export function readStreamAnswer(
  { admitted, decoded }: Pick<RequestContext, "admitted" | "decoded">,
  providerStream: ProviderStream,
  completedCleanly: boolean,
): StreamAnswer {
  const estimateOutput = () =>
    estimateDeliveredOutput(providerStream.targetOutput, requestedOutputLimit(admitted, decoded));
  const usage = resolveStreamUsage({
    providerStream,
    estimatedInputTokens: decoded.estimatedInputTokens,
    completedCleanly,
    estimatedOutputTokens: estimateOutput(),
  });
  return {
    usage,
    usageConflict: providerStream.usageConflict,
    adaptations: providerStream.adaptations,
    estimateOutput,
    reservedOutputTokens: Math.ceil(providerStream.targetOutput.reservedTokens),
    measuredInput: reportsInput(providerStream),
  };
}

function resolveStreamUsage(input: {
  providerStream: ProviderStream;
  estimatedInputTokens: number;
  completedCleanly: boolean;
  estimatedOutputTokens: number;
}): Usage {
  const { providerStream, completedCleanly } = input;
  const estimatedInput = String(Math.max(1, input.estimatedInputTokens));
  let evidenceUsage: Usage | undefined;
  let outputFloor = 0n;
  try {
    const evidence = providerStream.billingEvidence();
    evidenceUsage = evidence.usage;
    if (evidence.outputTokenFloor) outputFloor = BigInt(evidence.outputTokenFloor);
    if (
      (completedCleanly || providerStream.protocolComplete) &&
      evidence.finalOutputUsage &&
      evidenceUsage?.output_tokens !== undefined
    ) {
      return { ...evidenceUsage, input_tokens: evidenceUsage.input_tokens ?? estimatedInput };
    }
  } catch {
    evidenceUsage = undefined;
  }
  const observed = BigInt(evidenceUsage?.output_tokens ?? 0);
  const delivered = BigInt(input.estimatedOutputTokens || (providerStream.hasTargetOutput ? 1 : 0));
  const output = [observed, delivered, outputFloor].reduce((most, count) =>
    count > most ? count : most,
  );
  return {
    ...evidenceUsage,
    input_tokens: evidenceUsage?.input_tokens ?? estimatedInput,
    output_tokens: output.toString(),
  };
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

const abandonedResponse = (): AttemptResult => ({
  kind: "response",
  response: new Response(null, { status: CLIENT_ABORTED.status }),
});

export async function settleAbandonedAnswer(
  input: HandleStreamInput & {
    readonly error: unknown;
    readonly providerStream: ProviderStream;
    readonly responseId: string | null;
  },
): Promise<AttemptResult | undefined> {
  const { ctx, accounting, providerStream, attemptStartedAtMs, responseId } = input;
  if (!ctx.clientSignal.aborted || accounting.isFinalized) return undefined;
  if (!providerStream.hasTargetOutput && !clientLeft(input.error)) return undefined;
  await settleAnswer({
    ...input,
    ...readStreamAnswer(ctx, providerStream, false),
    latencyMs: performance.now() - attemptStartedAtMs,
    responseId,
    failure: CLIENT_ABORTED,
  });
  return abandonedResponse();
}

export async function endBrokenAnswer(
  input: HandleStreamInput & {
    readonly error: unknown;
    readonly providerStream: ProviderStream;
    readonly policy: StreamResponsePolicy;
    readonly chunks: readonly Uint8Array[];
    readonly responseId: string | null;
    readonly ttftMs?: number | undefined;
  },
): Promise<AttemptResult | undefined> {
  const { ctx, accounting, candidate, prepared, policy, providerStream } = input;
  if (accounting.isFinalized || ctx.drainSignal.aborted || !providerStream.hasTargetOutput)
    return undefined;
  const reviewed = await flushReviewedAnswer(policy, input.error, ctx.clientSignal);
  const failure = classifyMidStreamError(reviewed.error);
  await settleAnswer({
    ...input,
    ...readStreamAnswer(ctx, providerStream, false),
    latencyMs: performance.now() - input.attemptStartedAtMs,
    failure,
  });
  if (reviewed.error instanceof PolicyBlockError)
    return blockedAnswer(ctx, candidate, reviewed.error);
  const chunks = [...input.chunks, ...reviewed.chunks, brokenStreamFrame(ctx, failure)];
  const body = ctx.decoded.geminiStreamJsonArray
    ? encodeGeminiJsonArrayStream(chunks)
    : concatChunks(chunks);
  return {
    kind: "response",
    response: new Response(body as BodyInit, {
      status: 200,
      headers: baseStreamHeaders(ctx, candidate, prepared.droppedFields),
    }),
  };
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
    let abandoned = false;
    let failure: unknown;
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
          disconnectGraceMs: () => (totalBytes > 0 ? 0 : DISCONNECT_GRACE_MS),
          abortUpstream: input.abortUpstream,
        });
        try {
          for (;;) {
            const res =
              totalBytes === 0
                ? await readGuard.readFirst(attemptStartedAtMs + deps.config.firstContentTimeoutMs)
                : await readGuard.read(deps.config.streamIdleTimeoutMs);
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
            if (ctx.clientSignal.aborted) {
              abandoned = true;
              input.abortUpstream?.(ctx.clientSignal.reason);
              await reader.cancel().catch(() => undefined);
              break;
            }
          }
        } catch (err) {
          readGuard.dispose();
          await reader.cancel().catch(() => undefined);
          if (parts.length === 0 || ctx.drainSignal.aborted) throw err;
          if (ctx.clientSignal.aborted) abandoned = true;
          else failure = err;
        } finally {
          readGuard.dispose();
          try {
            reader.releaseLock();
          } catch {}
        }
        bytes = concatChunks(parts);
      }
    }

    const decodedFrames = decoder.read(bytes, !abandoned && failure === undefined);
    const events: SSEEvent[] = [];
    let answered = false;
    try {
      for (const event of decodedFrames.events) {
        const { skip, businessOutput } = relay.observe(event);
        answered ||= businessOutput;
        if (!skip) events.push(event);
      }
      if (decodedFrames.error) throw decodedFrames.error;
      if (failure !== undefined && !relay.terminal) throw failure;
      if (!abandoned) relay.assertComplete();
      failure = undefined;
    } catch (error) {
      if (!answered || isTerminalClientError(error)) throw error;
      failure = error;
    }
    if (abandoned && events.length === 0)
      throw new ModelError(499, "client_aborted", "Client disconnected");
    if (failure === undefined) events.push(...relay.missingEnd());
    const outChunks: Uint8Array[] = [];
    let policyError: PolicyBlockError | null = null;
    if (
      !abandoned &&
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
          const isTerminal =
            failure === undefined && (isStreamEnd(event) || i === events.length - 1);
          for (const processed of await policy.consumeChunk(rawChunk, isTerminal)) {
            outChunks.push(processed);
          }
        }
        for (const flushed of await policy.finalize()) {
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
    const estimateOutput = () => estimateDeliveredOutput(relay.outputStats, undefined);
    const usage: Usage = {
      ...relay.media.usage,
      input_tokens: relay.media.usage?.input_tokens ?? String(decoded.estimatedInputTokens),
      output_tokens: relay.media.usage?.output_tokens ?? String(estimateOutput()),
      ...(relay.media.imageCount !== undefined && relay.media.usage?.images === undefined
        ? { images: String(relay.media.imageCount) }
        : {}),
    };
    const latencyMs = performance.now() - attemptStartedAtMs;
    const broken = failure === undefined ? undefined : classifyMidStreamError(failure);
    await settleAnswer({
      ...input,
      usage,
      estimateOutput,
      usageConflict: relay.media.usageConflict,
      adaptations: relay.adaptations,
      latencyMs,
      failure: policyError ?? (ctx.clientSignal.aborted ? CLIENT_ABORTED : broken),
    });
    if (policyError) {
      return blockedAnswer(ctx, candidate, policyError);
    }
    if (abandoned) return abandonedResponse();
    if (broken) outChunks.push(brokenStreamFrame(ctx, broken));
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
