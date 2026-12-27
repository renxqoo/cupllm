import { reportSystemEvent } from "@gateway/db";
import {
  createGeminiJsonArrayStreamTransform,
  formatProtocolSseError,
  UpstreamStreamError,
  type createTerminalBuffer,
  type PreparedUpstreamRequest,
  type ProviderStream,
  type SSEEvent,
} from "@gateway/ai";
import type { Usage } from "@gateway/ai/values";
import { BillingError } from "@gateway/billing";
import type { RequestFailure } from "../../../error-response.ts";
import type { DispatchCandidate } from "../../../routing.ts";
import type { GatewayDeps, SettleSuccessInput } from "../../types.ts";
import { HOLD_EXHAUSTED, GATEWAY_DRAINING } from "../../failures.ts";
import {
  recordAdaptations,
  recordAnswerHealth,
  recordFinalAttempt,
  type AttemptScope,
} from "../outcome.ts";
import { createStreamCheckpoints } from "./stream-checkpoint.ts";
import type { StreamReadGuard } from "./stream-idle-wheel.ts";
import type { StreamResponsePolicy } from "./stream-policy.ts";
import {
  classifyMidStreamError,
  flushReviewedAnswer,
  mapStreamRetryReason,
} from "./broken-stream.ts";
import { EMPTY_BYTES, readStreamAnswer } from "./stream-relay.ts";

export type ConversationReadableStreamInput = AttemptScope & {
  readonly deps: GatewayDeps;
  readonly primaryCandidate?: DispatchCandidate | undefined;
  readonly attemptStartedAtMs: number;
  readonly ttftMs: number;
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly readGuard: StreamReadGuard;
  readonly decoder: ReturnType<PreparedUpstreamRequest["streamFraming"]["createDecoder"]>;
  readonly providerStream: ProviderStream;
  readonly policy: StreamResponsePolicy;
  readonly initialOutChunks: Uint8Array[];
  readonly terminalChunks: ReturnType<typeof createTerminalBuffer>;
  readonly responseId: { value: string | null };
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
    decoder,
    providerStream,
    policy,
    initialOutChunks,
    terminalChunks,
    responseId,
    headers,
  } = input;

  const { requestId, clientSignal, drainSignal } = ctx;
  const { operation } = ctx.decoded;
  const policyActive = policy.active;
  const reusableBatch: Uint8Array[] = [];

  deps.metrics.incrementActiveStreams();
  deps.metrics.recordTtft(ttftMs);

  let resolveStreamLifetime!: () => void;
  const streamLifetime = new Promise<void>((resolve) => {
    resolveStreamLifetime = resolve;
  });
  ctx.handoffStreamLifecycle(streamLifetime);

  let streamClosed = false;
  let controllerClosed = false;
  let errorEmitted = false;
  let completedCleanly = false;
  let abortedByClient = false;
  let deliveredBytes = initialOutChunks.length > 0;
  let settlementError: unknown = null;
  let finalizePromise: Promise<void> | null = null;
  let initialFlushed = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const consumeEventsSync = (events: readonly SSEEvent[], target: Uint8Array[]): void => {
    for (let i = 0; i < events.length; i++) {
      const frame = providerStream.consume(events[i]!, false);
      const hold = frame.terminal || providerStream.holdTerminal;
      const chunks = frame.chunks;
      for (let j = 0; j < chunks.length; j++) {
        const chunk = chunks[j]!;
        if (hold) terminalChunks.push(chunk);
        else target.push(chunk);
      }
    }
  };

  const consumeEventsAsync = async (
    events: readonly SSEEvent[],
    target: Uint8Array[],
  ): Promise<void> => {
    for (let i = 0; i < events.length; i++) {
      const frame = providerStream.consume(events[i]!, false);
      const hold = frame.terminal || providerStream.holdTerminal;
      const chunks = frame.chunks;
      for (let j = 0; j < chunks.length; j++) {
        const chunk = chunks[j]!;
        if (hold) {
          terminalChunks.push(chunk);
        } else {
          const processed = await policy.consumeChunk(chunk, false);
          for (let k = 0; k < processed.length; k++) {
            target.push(processed[k]!);
          }
        }
      }
    }
  };

  const closeController = (): void => {
    if (controllerClosed || !streamController) return;
    controllerClosed = true;
    try {
      streamController.close();
    } catch {}
  };

  const emitErrorFrame = (failure: RequestFailure): void => {
    if (errorEmitted || controllerClosed || clientSignal.aborted || !streamController) {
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
    emitErrorFrame({
      status: settlementError instanceof BillingError ? settlementError.httpStatus : 503,
      code: settlementError instanceof BillingError ? settlementError.code : "settlement_failed",
      message: settlementError instanceof Error ? settlementError.message : "Settlement failed",
    });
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
    await finalizeDetached(failure);
    closeController();
  };
  const onDrainAbort = () => void stopStream(GATEWAY_DRAINING);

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
  });

  const finalizeDetached = (
    terminalError?: RequestFailure,
    providerFailure?: UpstreamStreamError,
  ): Promise<void> => {
    if (finalizePromise) return finalizePromise;
    streamClosed = true;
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
        if (deliveredBytes || providerStream.hasTargetOutput) {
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
        clientSignal.removeEventListener("abort", onClientAbort);
        drainSignal.removeEventListener("abort", onDrainAbort);
        deps.metrics.decrementActiveStreams();
        resolveStreamLifetime();
      }
    })();
    finalizePromise = work;
    return finalizePromise;
  };

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
    async pull(controller) {
      if (streamClosed || controllerClosed) {
        await finalizeDetached();
        closeController();
        return;
      }
      if (!initialFlushed) {
        const failure = await checkpoints.save();
        if (finalizePromise) {
          await finalizeDetached();
          closeController();
          return;
        }
        if (failure && failure !== HOLD_EXHAUSTED) return stopStream(failure);
        initialFlushed = true;
        for (const chunk of initialOutChunks) {
          deliveredBytes = true;
          controller.enqueue(chunk);
        }
        initialOutChunks.length = 0;
        if (failure) return stopStream(failure);
        return;
      }
      try {
        while (!streamClosed && !controllerClosed) {
          const readRes = await readGuard.read(deps.config.streamIdleTimeoutMs);
          if (streamClosed || controllerClosed) {
            await finalizeDetached();
            closeController();
            return;
          }
          if (readRes.done) {
            readGuard.dispose();
            const { events, error } = decoder.read(EMPTY_BYTES, true);
            reusableBatch.length = 0;
            if (policyActive) {
              await consumeEventsAsync(events, reusableBatch);
            } else {
              consumeEventsSync(events, reusableBatch);
            }
            if (error) throw error;
            providerStream.assertComplete();
            const { usage } = readStreamAnswer(ctx, providerStream, true);
            const finalized = providerStream.finalize(usage);
            terminalChunks.push(...finalized);
            let finalOut: Iterable<Uint8Array>;
            if (policyActive) {
              const collected: Uint8Array[] = [];
              for (const chunk of terminalChunks) {
                for (const processed of await policy.consumeChunk(chunk, true)) {
                  collected.push(processed);
                }
              }
              for (const flushed of await policy.finalize(clientSignal)) {
                collected.push(flushed);
              }
              finalOut = collected;
            } else {
              finalOut = terminalChunks;
            }
            completedCleanly = true;
            if (streamClosed || controllerClosed || errorEmitted) {
              await finalizeDetached();
              closeController();
              return;
            }
            clientSignal.removeEventListener("abort", onClientAbort);
            drainSignal.removeEventListener("abort", onDrainAbort);
            await finalizeDetached();
            if (controllerClosed || closeOnSettlementError()) return;
            for (let i = 0; i < reusableBatch.length; i++) controller.enqueue(reusableBatch[i]!);
            reusableBatch.length = 0;
            for (const chunk of finalOut) controller.enqueue(chunk);
            closeController();
            return;
          }
          const { events, error } = decoder.read(readRes.value, false);
          reusableBatch.length = 0;
          if (policyActive) {
            await consumeEventsAsync(events, reusableBatch);
          } else {
            consumeEventsSync(events, reusableBatch);
          }
          if (error) throw error;
          if (streamClosed || controllerClosed) {
            await finalizeDetached();
            closeController();
            return;
          }
          if (events.length > 0) {
            const failure = await checkpoints.save();
            if (streamClosed || controllerClosed) return;
            if (failure) return stopStream(failure);
          }
          if (reusableBatch.length > 0) {
            deliveredBytes = true;
            for (let i = 0; i < reusableBatch.length; i++) controller.enqueue(reusableBatch[i]!);
            reusableBatch.length = 0;
            return;
          }
        }
      } catch (error) {
        readGuard.dispose();
        clientSignal.removeEventListener("abort", onClientAbort);
        drainSignal.removeEventListener("abort", onDrainAbort);
        if (drainSignal.aborted && !clientSignal.aborted) {
          emitErrorFrame(GATEWAY_DRAINING);
          await finalizeDetached(GATEWAY_DRAINING);
          closeController();
          return;
        }
        const alreadyClosed = streamClosed || controllerClosed || errorEmitted;
        const reviewed = await flushReviewedAnswer(policy, error, clientSignal);
        const terminalError = classifyMidStreamError(reviewed.error);
        await finalizeDetached(
          terminalError,
          reviewed.error instanceof UpstreamStreamError ? reviewed.error : undefined,
        );
        if (!alreadyClosed && !clientSignal.aborted && !closeOnSettlementError()) {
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
      controllerClosed = true;
      clientSignal.removeEventListener("abort", onClientAbort);
      drainSignal.removeEventListener("abort", onDrainAbort);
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
