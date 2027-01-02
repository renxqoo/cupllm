import {
  createProviderRelayStream,
  isReviewedOperation,
  isStreamEnd,
  type SSEEvent,
} from "@gateway/ai";
import { ModelError, type Usage } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import { CLIENT_ABORTED, isTerminalClientError } from "../../failures.ts";
import type { AttemptResult } from "../../types.ts";
import { estimateDeliveredOutput } from "../../usage-bounds.ts";
import { DISCONNECT_GRACE_MS, resolveRouteTimeouts } from "../lifecycle.ts";
import { settleAnswer } from "../outcome.ts";
import { brokenStreamFrame, classifyMidStreamError } from "./broken-stream.ts";
import { createStreamReadGuard } from "./stream-idle-wheel.ts";
import { createStreamResponsePolicy, PolicyBlockError } from "./stream-policy.ts";
import {
  abandonedResponse,
  baseStreamHeaders,
  blockedAnswer,
  concatChunks,
  EMPTY_BYTES,
  handlePreFirstByteError,
  type HandleStreamInput,
} from "./stream-relay.ts";

const utf8Encoder = new TextEncoder();

async function readRelayStreamBytes(input: HandleStreamInput): Promise<{
  readonly bytes: Uint8Array;
  readonly abandoned: boolean;
  readonly failure: unknown;
}> {
  const { deps, ctx, candidate, fastResult, attemptStartedAtMs } = input;
  const timeouts = resolveRouteTimeouts(candidate.route, deps.config);
  if (fastResult.fast) {
    if (fastResult.body.byteLength > deps.config.maxBodyBytes) {
      throw new GatewayError(
        502,
        "invalid_upstream",
        "Upstream stream exceeds configured size limit",
      );
    }
    return { bytes: fastResult.body, abandoned: false, failure: undefined };
  }
  const reader = fastResult.response.body?.getReader();
  if (!reader) {
    return { bytes: EMPTY_BYTES, abandoned: false, failure: undefined };
  }
  const parts: Uint8Array[] = [];
  let totalBytes = 0;
  let abandoned = false;
  let failure: unknown;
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
          ? await readGuard.readFirst(attemptStartedAtMs + timeouts.firstContentTimeoutMs)
          : await readGuard.read(timeouts.streamIdleTimeoutMs);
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
        void reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch (err) {
    readGuard.dispose();
    void reader.cancel().catch(() => undefined);
    if (parts.length === 0 || ctx.drainSignal.aborted) throw err;
    if (ctx.clientSignal.aborted) abandoned = true;
    else failure = err;
  } finally {
    readGuard.dispose();
    try {
      reader.releaseLock();
    } catch {}
  }
  return { bytes: concatChunks(parts), abandoned, failure };
}

async function applyRelayStreamPolicy(
  input: HandleStreamInput,
  events: readonly SSEEvent[],
  abandoned: boolean,
  hasFailure: boolean,
): Promise<{
  readonly outChunks: Uint8Array[];
  readonly policyError: PolicyBlockError | null;
}> {
  const { deps, ctx, candidate, prepared } = input;
  const { decoded } = ctx;
  const outChunks: Uint8Array[] = [];
  if (
    abandoned ||
    !isReviewedOperation(decoded.operation) ||
    (deps.config.piiGuardMode === "off" && deps.moderationWebhook === null)
  ) {
    for (const event of events) {
      outChunks.push(event.wireBytes ?? utf8Encoder.encode(event.wire));
    }
    return { outChunks, policyError: null };
  }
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
      const isTerminal = !hasFailure && (isStreamEnd(event) || i === events.length - 1);
      for (const processed of await policy.consumeChunk(rawChunk, isTerminal)) {
        outChunks.push(processed);
      }
    }
    for (const flushed of await policy.finalize()) {
      outChunks.push(flushed);
    }
    return { outChunks, policyError: null };
  } catch (err) {
    await policy.cancelPending().catch(() => undefined);
    if (err instanceof PolicyBlockError) {
      return { outChunks, policyError: err };
    }
    throw err;
  }
}

export async function handleRelayStream(input: HandleStreamInput): Promise<AttemptResult> {
  const { ctx, candidate, prepared, upstreamStatus, attemptStartedAtMs } = input;
  const { decoded } = ctx;
  const decoder = prepared.streamFraming.createDecoder();
  const relay = createProviderRelayStream(
    decoded.operation,
    prepared.usageDialect,
    prepared.mergedOverrides,
    upstreamStatus,
    decoded.candidates,
    input.accounting.openStreamMetrics(candidate, input.primaryCandidate),
  );
  const headers = baseStreamHeaders(ctx, candidate, prepared.droppedFields);

  try {
    const { bytes, abandoned, failure: readFailure } = await readRelayStreamBytes(input);
    let failure = readFailure;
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
    if (abandoned && !answered) throw new ModelError(499, "client_aborted", "Client disconnected");
    if (failure === undefined) events.push(...relay.missingEnd());
    const { outChunks, policyError } = await applyRelayStreamPolicy(
      input,
      events,
      abandoned,
      failure !== undefined,
    );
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
