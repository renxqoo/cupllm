import type { SSEEvent } from "@gateway/ai";
import { isConversationalOperation, ModelError } from "@gateway/ai/values";
import { CLIENT_ABORTED } from "../../failures.ts";
import type { AttemptResult } from "../../types.ts";
import { DISCONNECT_GRACE_MS, resolveRouteTimeouts } from "../lifecycle.ts";
import { settleAnswer } from "../outcome.ts";
import { createStreamReadGuard } from "./stream-idle-wheel.ts";
import { handleRelayStream } from "./stream-media.ts";
import { createConversationStreamPipeline } from "./stream-pipeline.ts";
import { PolicyBlockError } from "./stream-policy.ts";
import { createConversationReadableStream } from "./stream-readable.ts";
import {
  baseStreamHeaders,
  blockedAnswer,
  EMPTY_BYTES,
  endBrokenAnswer,
  handlePreFirstByteError,
  hasBillableEvidence,
  readStreamAnswer,
  settleAbandonedAnswer,
  type HandleStreamInput,
} from "./stream-relay.ts";

export type { HandleStreamInput } from "./stream-relay.ts";

async function handleConversationStream(input: HandleStreamInput): Promise<AttemptResult> {
  const {
    deps,
    ctx,
    accounting,
    candidate,
    prepared,
    fastResult,
    attemptStartedAtMs,
    abortUpstream,
  } = input;
  const pipeline = createConversationStreamPipeline(input);
  const { decoder, providerStream, policy, policyActive, terminalChunks, responseId } = pipeline;
  const headers = baseStreamHeaders(ctx, candidate, prepared.droppedFields);

  if (fastResult.fast) {
    if (fastResult.body.byteLength > deps.config.maxBodyBytes) {
      return {
        kind: "retry",
        status: 502,
        code: "invalid_upstream",
        message: "Upstream stream exceeds configured size limit",
        reason: "invalid_answer",
      };
    }
    const outChunks: Uint8Array[] = [];
    const policyState: { error: PolicyBlockError | null } = { error: null };
    try {
      const { events, error } = decoder.read(fastResult.body, true);
      if (policyActive) {
        await pipeline.consumeEventsAsync(events, outChunks, {
          allowFallback: true,
          catchPolicyBlock: policyState,
        });
      } else {
        pipeline.consumeEventsSync(events, true, outChunks);
      }
      if (error) throw error;
      return await pipeline.completeBufferedStream({
        streamInput: input,
        chunks: outChunks,
        headers,
        policyError: policyState.error,
      });
    } catch (error) {
      const abandoned = await settleAbandonedAnswer({
        ...input,
        error,
        providerStream,
        responseId: responseId.value,
      });
      if (abandoned) return abandoned;
      const broken = await endBrokenAnswer({
        ...input,
        error: policyState.error ?? error,
        providerStream,
        policy,
        chunks: outChunks,
        responseId: responseId.value,
      });
      if (broken) return broken;
      return handlePreFirstByteError({
        ...input,
        error,
        fallbackMessage: "Upstream stream error",
      });
    }
  }

  const upstreamBody = fastResult.response.body;
  if (!upstreamBody) {
    return {
      kind: "retry",
      status: 502,
      code: "empty_upstream_stream",
      message: "Upstream returned an empty stream body",
      reason: "stream_error",
    };
  }

  const reader = upstreamBody.getReader();
  const readGuard = createStreamReadGuard({
    reader,
    clientSignal: ctx.clientSignal,
    drainSignal: ctx.drainSignal,
    disconnectGraceMs: () => (hasBillableEvidence(providerStream) ? 0 : DISCONNECT_GRACE_MS),
    abortUpstream,
  });
  const initialOutChunks: Uint8Array[] = [];
  let upstreamDone = false;
  let sawUpstreamContent = false;
  let sawFirstByte = false;
  let ttftMs = 0;
  let initialBytes = 0;

  const trackInitialBytes = (byteLength: number): void => {
    initialBytes += byteLength;
    if (initialBytes > deps.config.maxBodyBytes) {
      throw new ModelError(502, "stream_interrupted", "Upstream initial frames exceed limit");
    }
  };

  const consumeInitialEvents = async (events: readonly SSEEvent[]) => {
    await pipeline.consumeEventsAsync(events, initialOutChunks, {
      allowFallback: !sawFirstByte,
      onOutputBytes: trackInitialBytes,
    });
    if (!sawUpstreamContent && (hasBillableEvidence(providerStream) || policy.hasPending)) {
      sawUpstreamContent = true;
      ttftMs = performance.now() - attemptStartedAtMs;
    }
    if (
      !sawFirstByte &&
      (initialOutChunks.length > 0 || (!policyActive && terminalChunks.length > 0)) &&
      hasBillableEvidence(providerStream)
    ) {
      sawFirstByte = true;
      if (ttftMs === 0) ttftMs = performance.now() - attemptStartedAtMs;
    }
  };

  const timeouts = resolveRouteTimeouts(candidate.route, deps.config);
  try {
    const firstByteDeadlineMs = attemptStartedAtMs + timeouts.firstContentTimeoutMs;
    while (!sawFirstByte) {
      const readRes = sawUpstreamContent
        ? await readGuard.read(timeouts.streamIdleTimeoutMs)
        : await readGuard.readFirst(firstByteDeadlineMs);
      if (readRes.done) {
        upstreamDone = true;
        const { events, error } = decoder.read(EMPTY_BYTES, true);
        await consumeInitialEvents(events);
        if (error) throw error;
        break;
      }
      const { events, error } = decoder.read(readRes.value, false);
      await consumeInitialEvents(events);
      if (error) throw error;
      if (ctx.clientSignal.aborted && hasBillableEvidence(providerStream))
        throw new ModelError(CLIENT_ABORTED.status, CLIENT_ABORTED.code, CLIENT_ABORTED.message);
    }

    if (upstreamDone) {
      readGuard.dispose();
      return await pipeline.completeBufferedStream({
        streamInput: input,
        chunks: initialOutChunks,
        headers,
        ttftMs,
        beforeSettle: () => reader.releaseLock(),
      });
    }
  } catch (error) {
    readGuard.dispose();
    abortUpstream?.(error);
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {}
    if (error instanceof PolicyBlockError) await policy.cancelPending().catch(() => undefined);
    if (error instanceof PolicyBlockError && !accounting.isFinalized) {
      const latencyMs = performance.now() - attemptStartedAtMs;
      const answer = readStreamAnswer(ctx, providerStream, false);
      await settleAnswer({
        ...input,
        ...answer,
        latencyMs,
        ttftMs: ttftMs > 0 ? ttftMs : latencyMs,
        responseId: responseId.value,
        failure: error,
      });
      return blockedAnswer(ctx, candidate, error);
    }
    const abandoned = await settleAbandonedAnswer({
      ...input,
      error,
      providerStream,
      responseId: responseId.value,
    });
    if (abandoned) return abandoned;
    const broken = await endBrokenAnswer({
      ...input,
      error,
      providerStream,
      policy,
      chunks: initialOutChunks,
      responseId: responseId.value,
      ...(ttftMs > 0 && { ttftMs }),
    });
    if (broken) return broken;
    await policy.cancelPending().catch(() => undefined);
    return handlePreFirstByteError({
      ...input,
      error,
      fallbackMessage: "Upstream stream failed before first byte",
    });
  }

  return {
    kind: "response",
    response: createConversationReadableStream({
      ...input,
      ttftMs,
      reader,
      readGuard,
      pipeline,
      initialOutChunks,
      headers,
    }),
  };
}

export function handleStreamResponse(input: HandleStreamInput): Promise<AttemptResult> {
  if (isConversationalOperation(input.ctx.decoded.operation)) {
    return handleConversationStream(input);
  }
  return handleRelayStream(input);
}
