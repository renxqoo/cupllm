import {
  createGeminiJsonArrayStreamTransform,
  formatProtocolSseError,
  UpstreamStreamError,
} from "@gateway/ai";
import type { Usage } from "@gateway/ai/values";
import { BillingError } from "@gateway/billing";
import { reportSystemEvent } from "@gateway/db";
import type { RequestFailure } from "../../../error-response.ts";
import type { DispatchCandidate } from "../../../routing.ts";
import { BILLING_UNAVAILABLE, GATEWAY_DRAINING, HOLD_EXHAUSTED } from "../../failures.ts";
import type { GatewayDeps, SettleSuccessInput } from "../../types.ts";
import { resolveRouteTimeouts } from "../lifecycle.ts";
import {
  recordAdaptations,
  recordAnswerHealth,
  recordFinalAttempt,
  type AttemptScope,
} from "../outcome.ts";
import {
  classifyMidStreamError,
  flushReviewedAnswer,
  mapStreamRetryReason,
} from "./broken-stream.ts";
import { createStreamCheckpoints } from "./stream-checkpoint.ts";
import type { StreamReadGuard } from "./stream-idle-wheel.ts";
import type { ConversationStreamPipeline } from "./stream-pipeline.ts";
import { EMPTY_BYTES, hasBillableEvidence, readStreamAnswer } from "./stream-relay.ts";

type StreamPhase = "opening" | "streaming" | "completing" | "stopping" | "closed";

export type ConversationReadableStreamInput = AttemptScope & {
  readonly deps: GatewayDeps;
  readonly primaryCandidate?: DispatchCandidate | undefined;
  readonly attemptStartedAtMs: number;
  readonly ttftMs: number;
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly readGuard: StreamReadGuard;
  readonly pipeline: ConversationStreamPipeline;
  readonly initialOutChunks: Uint8Array[];
  readonly headers: Record<string, string>;
};

const NO_OUTPUT: RequestFailure = {
  status: 502,
  code: "stream_no_output",
  message: "Stream terminated without output",
};

export function createConversationReadableStream(input: ConversationReadableStreamInput): Response {
  const {
    deps,
    ctx,
    accounting,
    candidate,
    primaryCandidate,
    attemptStartedAtMs,
    ttftMs,
    reader,
    readGuard,
    pipeline,
    initialOutChunks,
    headers,
  } = input;

  const timeouts = resolveRouteTimeouts(candidate.route, deps.config);
  const { decoder, providerStream, policy, policyActive, responseId } = pipeline;
  const { requestId, clientSignal, drainSignal } = ctx;
  const { operation } = ctx.decoded;
  const reusableBatch: Uint8Array[] = [];

  deps.metrics.incrementActiveStreams();
  deps.metrics.recordTtft(ttftMs);

  let resolveStreamLifetime!: () => void;
  const streamLifetime = new Promise<void>((resolve) => {
    resolveStreamLifetime = resolve;
  });
  ctx.handoffStreamLifecycle(streamLifetime);

  let phase: StreamPhase = "opening";
  let completedCleanly = false;
  let abortedByClient = false;
  let errorEmitted = false;
  let deliveredBytes = initialOutChunks.length > 0;
  let settlementError: unknown = null;
  let finalizePromise: Promise<void> | null = null;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const currentPhase = (): StreamPhase => phase;
  const isActive = (): boolean => phase === "opening" || phase === "streaming";

  const closeController = (): void => {
    if (phase === "closed" || !streamController) return;
    phase = "closed";
    try {
      streamController.close();
    } catch {}
  };

  const emitErrorFrame = (failure: RequestFailure): void => {
    if (errorEmitted || phase === "closed" || clientSignal.aborted || !streamController) {
      return;
    }
    errorEmitted = true;
    try {
      streamController.enqueue(
        formatProtocolSseError(operation, failure.status, failure.code, failure.message, requestId),
      );
    } catch {}
  };

  const closeOnSettlementError = (): boolean => {
    if (!settlementError) return false;
    emitErrorFrame(
      settlementError instanceof BillingError &&
        (settlementError.code === BILLING_UNAVAILABLE.code ||
          settlementError.code === HOLD_EXHAUSTED.code)
        ? {
            status: settlementError.httpStatus,
            code: settlementError.code,
            message: settlementError.message,
          }
        : BILLING_UNAVAILABLE,
    );
    closeController();
    return true;
  };

  const onClientAbort = () => {
    abortedByClient = true;
    closeController();
    void finalizeDetached();
  };

  const stopStream = async (failure: RequestFailure): Promise<void> => {
    if (finalizePromise) return finalizePromise;
    emitErrorFrame(failure);
    if (phase === "opening" || phase === "streaming") phase = "stopping";
    await finalizeDetached(failure);
    closeController();
  };

  const onDrainAbort = () => void stopStream(GATEWAY_DRAINING);

  const detachSignals = (): void => {
    clientSignal.removeEventListener("abort", onClientAbort);
    drainSignal.removeEventListener("abort", onDrainAbort);
  };

  const currentAnswer = (): SettleSuccessInput => ({
    candidate,
    primaryCandidate,
    ...readStreamAnswer(ctx, providerStream, completedCleanly),
    latencyMs: performance.now() - attemptStartedAtMs,
    ttftMs,
    responseId: responseId.value,
  });

  const checkpoints = createStreamCheckpoints({
    deps,
    accounting,
    answer: currentAnswer,
    stop: (failure) => void stopStream(failure),
    onBackgroundRetry: (failure, attempt) => {
      reportSystemEvent(deps.db, {
        service: "gateway",
        code: "stream_checkpoint_retry",
        subject: ctx.apiKey.organizationId,
        error: failure.message,
        detail: {
          request_id: requestId,
          attempt,
          error_code: failure.code,
        },
      });
    },
  });

  const finalizeDetached = (
    terminalError?: RequestFailure,
    providerFailure?: UpstreamStreamError,
  ): Promise<void> => {
    if (finalizePromise) return finalizePromise;
    if (phase === "opening" || phase === "streaming") phase = "stopping";
    const saved = checkpoints.close();
    const work = (async () => {
      let settledUsage: Usage | null = null;
      const effectiveError: RequestFailure | null =
        terminalError ??
        (!completedCleanly && abortedByClient
          ? {
              status: 499,
              code: "client_aborted",
              message: "Client disconnected mid-stream",
            }
          : !completedCleanly && drainSignal.aborted
            ? GATEWAY_DRAINING
            : null);
      try {
        readGuard.dispose();
        await Promise.all([saved, reader.cancel().catch(() => undefined)]);
        try {
          reader.releaseLock();
        } catch {}
        if (policyActive) {
          await policy.cancelPending().catch(() => undefined);
        }
        const latencyMs = performance.now() - attemptStartedAtMs;
        if (deliveredBytes || hasBillableEvidence(providerStream)) {
          const answer = currentAnswer();
          settledUsage = answer.usage;
          const settled = await accounting.settleSuccess({
            ...answer,
            ...(effectiveError ? { errorCode: effectiveError.code } : {}),
          });
          recordAnswerHealth(
            deps,
            candidate,
            { ttftMs, latencyMs, outputTokens: Number(settled.usage.output_tokens ?? 0) },
            effectiveError,
            providerFailure && providerFailure.provider.retry_kind !== "client_error"
              ? mapStreamRetryReason(providerFailure)
              : undefined,
          );
          recordAdaptations(input, answer.adaptations);
          recordFinalAttempt(ctx, candidate, {
            failure: effectiveError ?? undefined,
            chargeId: settled.chargeId,
            latencyMs,
            ttftMs,
            responseId: responseId.value,
          });
        } else {
          const failure = effectiveError ?? NO_OUTPUT;
          await accounting.releaseOnFailure({ candidate, latencyMs, errorCode: failure.code });
          recordFinalAttempt(ctx, candidate, {
            failure,
            latencyMs,
            ttftMs,
            responseId: responseId.value,
          });
        }
      } catch (error) {
        settlementError = error;
        let failedCostAtoms = 0n;
        if (settledUsage) {
          try {
            failedCostAtoms = accounting.estimateCustomerCostAtoms(candidate, settledUsage);
          } catch {
            failedCostAtoms = 0n;
          }
        }
        reportSystemEvent(deps.db, {
          service: "gateway",
          code: "stream_settlement_failed",
          subject: ctx.apiKey.organizationId,
          error,
          detail: { request_id: requestId, customer_cost_atoms: failedCostAtoms },
        });
        if (!accounting.isFinalized) {
          await accounting
            .releaseOnFailure({
              candidate,
              latencyMs: performance.now() - attemptStartedAtMs,
              errorCode: "stream_settlement_failed",
            })
            .catch(() => undefined);
        }
        ctx.recordRequestLog({
          channelId: candidate.route.channelId,
          modelPublicId: candidate.model.publicId,
          httpStatus: error instanceof BillingError ? error.httpStatus : 503,
          durationMs: performance.now() - ctx.decoded.startedAtMs,
          ttftMs,
          errorCode: error instanceof BillingError ? error.code : "stream_settlement_failed",
          errorMessage: error instanceof Error ? error.message : "Stream settlement failed",
          responseId: responseId.value,
        });
      } finally {
        readGuard.dispose();
        detachSignals();
        deps.metrics.decrementActiveStreams();
        resolveStreamLifetime();
      }
    })();
    finalizePromise = work;
    return finalizePromise;
  };

  const consumeChunkEvents = async (bytes: Uint8Array, flush: boolean): Promise<unknown> => {
    const { events, error } = decoder.read(bytes, flush);
    reusableBatch.length = 0;
    if (policyActive) {
      await pipeline.consumeEventsAsync(events, reusableBatch, { allowFallback: false });
    } else {
      pipeline.consumeEventsSync(events, false, reusableBatch);
    }
    return error;
  };

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
    async pull(controller) {
      if (!isActive()) {
        await finalizeDetached();
        closeController();
        return;
      }
      if (currentPhase() === "opening") {
        const asyncFailure = checkpoints.failure();
        if (asyncFailure) return stopStream(asyncFailure);
        if (accounting.isCoveredByHold(currentAnswer())) {
          phase = "streaming";
          for (const chunk of initialOutChunks) {
            deliveredBytes = true;
            controller.enqueue(chunk);
          }
          initialOutChunks.length = 0;
          const notifyFailure = checkpoints.notify();
          if (notifyFailure) return stopStream(notifyFailure);
          return;
        }
        const failure = await checkpoints.save();
        if (currentPhase() !== "opening" || finalizePromise) {
          await finalizeDetached();
          closeController();
          return;
        }
        if (failure && failure !== HOLD_EXHAUSTED) return stopStream(failure);
        phase = "streaming";
        for (const chunk of initialOutChunks) {
          deliveredBytes = true;
          controller.enqueue(chunk);
        }
        initialOutChunks.length = 0;
        if (failure) return stopStream(failure);
        return;
      }
      try {
        while (currentPhase() === "streaming") {
          const readRes = await readGuard.read(timeouts.streamIdleTimeoutMs);
          if (currentPhase() !== "streaming") {
            await finalizeDetached();
            closeController();
            return;
          }
          if (readRes.done) {
            readGuard.dispose();
            const error = await consumeChunkEvents(EMPTY_BYTES, true);
            if (error) throw error;
            providerStream.assertComplete();
            const { usage } = readStreamAnswer(ctx, providerStream, true);
            const finalOut = await pipeline.finalizeTerminalChunks(usage, clientSignal);
            completedCleanly = true;
            const asyncFailure = checkpoints.failure();
            if (asyncFailure) return stopStream(asyncFailure);
            if (currentPhase() !== "streaming" || errorEmitted) {
              await finalizeDetached();
              closeController();
              return;
            }
            phase = "completing";
            detachSignals();
            await finalizeDetached();
            if (currentPhase() === "closed" || closeOnSettlementError()) return;
            for (let i = 0; i < reusableBatch.length; i++) controller.enqueue(reusableBatch[i]!);
            reusableBatch.length = 0;
            for (const chunk of finalOut) controller.enqueue(chunk);
            closeController();
            return;
          }
          const error = await consumeChunkEvents(readRes.value, false);
          if (error) throw error;
          if (currentPhase() !== "streaming") {
            await finalizeDetached();
            closeController();
            return;
          }
          if (reusableBatch.length > 0) {
            const asyncFailure = checkpoints.failure();
            if (asyncFailure) {
              reusableBatch.length = 0;
              return stopStream(asyncFailure);
            }
            if (accounting.isCoveredByHold(currentAnswer())) {
              deliveredBytes = true;
              for (let i = 0; i < reusableBatch.length; i++) controller.enqueue(reusableBatch[i]!);
              reusableBatch.length = 0;
              const notifyFailure = checkpoints.notify();
              if (notifyFailure) return stopStream(notifyFailure);
              return;
            }
            const failure = await checkpoints.save();
            if (currentPhase() !== "streaming") return;
            if (failure) {
              reusableBatch.length = 0;
              return stopStream(failure);
            }
            deliveredBytes = true;
            for (let i = 0; i < reusableBatch.length; i++) controller.enqueue(reusableBatch[i]!);
            reusableBatch.length = 0;
            return;
          }
        }
      } catch (error) {
        readGuard.dispose();
        detachSignals();
        if (drainSignal.aborted && !clientSignal.aborted) {
          emitErrorFrame(GATEWAY_DRAINING);
          await finalizeDetached(GATEWAY_DRAINING);
          closeController();
          return;
        }
        const canEmit = isActive() && !errorEmitted;
        const reviewed = await flushReviewedAnswer(policy, error, clientSignal);
        const terminalError = classifyMidStreamError(reviewed.error);
        await finalizeDetached(
          terminalError,
          reviewed.error instanceof UpstreamStreamError ? reviewed.error : undefined,
        );
        if (
          canEmit &&
          currentPhase() !== "closed" &&
          !clientSignal.aborted &&
          !closeOnSettlementError()
        ) {
          try {
            for (const chunk of [...reusableBatch, ...reviewed.chunks]) controller.enqueue(chunk);
            controller.enqueue(
              formatProtocolSseError(
                operation,
                terminalError.status,
                terminalError.code,
                terminalError.message,
                requestId,
              ),
            );
          } catch {}
          closeController();
        }
      }
    },
    cancel() {
      if (!completedCleanly && !drainSignal.aborted) {
        abortedByClient = true;
      }
      phase = "closed";
      detachSignals();
      void finalizeDetached();
    },
  });

  if (clientSignal.aborted) {
    onClientAbort();
  } else {
    clientSignal.addEventListener("abort", onClientAbort, { once: true });
  }
  if (drainSignal.aborted) {
    onDrainAbort();
  } else {
    drainSignal.addEventListener("abort", onDrainAbort, { once: true });
  }

  const bodyStream = ctx.decoded.geminiStreamJsonArray
    ? readable.pipeThrough(createGeminiJsonArrayStreamTransform())
    : readable;
  return new Response(bodyStream, { status: 200, headers });
}
