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
  const { providerStream, policy, responseId } = pipeline;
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
  let deliveredBytes = false;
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
    const finalizeStart = performance.now();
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
        void reader.cancel().catch(() => undefined);
        try {
          reader.releaseLock();
        } catch {}
        await saved;
        if (policy.active) {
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
        deps.metrics.recordPhase("stream_finalize", performance.now() - finalizeStart);
        deps.metrics.decrementActiveStreams();
        resolveStreamLifetime();
      }
    })();
    finalizePromise = work;
    return finalizePromise;
  };

  let outputStarted = false;
  function enqueue(
    controller: ReadableStreamDefaultController<Uint8Array>,
    chunks: Iterable<Uint8Array>,
  ) {
    let emitted = false;
    for (const chunk of chunks) {
      controller.enqueue(chunk);
      emitted = true;
    }
    if (!outputStarted && emitted && providerStream.hasTargetOutput) {
      outputStarted = true;
      deps.metrics.recordPhase("first_output", performance.now() - ctx.startedAtMs);
    }
  }
  const readyToFinalize = () => providerStream.ended && !policy.active;
  const source: UnderlyingDefaultSource<Uint8Array> = {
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
        const covered = accounting.isCoveredByHold(currentAnswer());
        const failure = covered ? undefined : await checkpoints.save();
        if (currentPhase() !== "opening" || finalizePromise) {
          await finalizeDetached();
          closeController();
          return;
        }
        if (failure && (failure !== HOLD_EXHAUSTED || pipeline.splitTerminalText))
          return stopStream(failure);
        phase = "streaming";
        deliveredBytes = initialOutChunks.length > 0;
        enqueue(controller, initialOutChunks);
        initialOutChunks.length = 0;
        if (failure) return stopStream(failure);
        if (!readyToFinalize() || (controller.desiredSize ?? 0) < 0) {
          if (covered) {
            const notifyFailure = checkpoints.notify();
            if (notifyFailure) return stopStream(notifyFailure);
          }
          if (deliveredBytes) return;
        }
      }
      try {
        while (currentPhase() === "streaming") {
          const readRes = providerStream.ended
            ? { done: true as const }
            : await readGuard.read(timeouts.streamIdleTimeoutMs);
          if (currentPhase() !== "streaming") {
            await finalizeDetached();
            closeController();
            return;
          }
          if (readRes.done) {
            readGuard.dispose();
            if (!providerStream.ended)
              await pipeline.consumeBytes(EMPTY_BYTES, true, reusableBatch, {
                allowFallback: false,
              });
            providerStream.assertComplete();
          } else {
            await pipeline.consumeBytes(readRes.value, false, reusableBatch, {
              allowFallback: false,
            });
          }
          if (readRes.done && !(pipeline.splitTerminalText && reusableBatch.length > 0)) {
            const finalOut = await pipeline.finalizeTerminalChunks(clientSignal);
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
            enqueue(controller, reusableBatch);
            reusableBatch.length = 0;
            enqueue(controller, finalOut);
            closeController();
            return;
          }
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
            const covered = accounting.isCoveredByHold(currentAnswer());
            if (!covered) {
              const failure = await checkpoints.save();
              if (currentPhase() !== "streaming") return;
              if (failure) {
                reusableBatch.length = 0;
                return stopStream(failure);
              }
            }
            deliveredBytes = true;
            enqueue(controller, reusableBatch);
            reusableBatch.length = 0;
            if (readyToFinalize()) continue;
            if (covered) {
              const notifyFailure = checkpoints.notify();
              if (notifyFailure) return stopStream(notifyFailure);
            }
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
  };
  const readable = new ReadableStream<Uint8Array>(source, { highWaterMark: 0 });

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
