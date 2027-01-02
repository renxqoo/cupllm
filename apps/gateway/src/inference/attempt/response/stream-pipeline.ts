import {
  createProviderStream,
  createTerminalBuffer,
  encodeGeminiJsonArrayStream,
  extractStreamResponseId,
  nestedStreamPayload,
  readIncludeChatUsage,
  type ProviderStream,
} from "@gateway/ai";
import type { Protocol } from "@gateway/ai/values";
import { CLIENT_ABORTED } from "../../failures.ts";
import type { AttemptResult } from "../../types.ts";
import { measureDeliveredOutput, requestedOutputLimit } from "../../usage-bounds.ts";
import { settleAnswer } from "../outcome.ts";
import {
  createStreamResponsePolicy,
  PolicyBlockError,
  type StreamResponsePolicy,
} from "./stream-policy.ts";
import {
  blockedAnswer,
  concatChunks,
  readStreamAnswer,
  type HandleStreamInput,
  type StreamAnswer,
} from "./stream-relay.ts";

type ConsumeEventsOptions = {
  readonly allowFallback: boolean;
  readonly onOutputBytes?: ((byteLength: number) => void) | undefined;
  readonly catchPolicyBlock?: { error: PolicyBlockError | null } | undefined;
};

export type ConversationStreamPipeline = {
  readonly providerStream: ProviderStream;
  readonly policy: StreamResponsePolicy;
  readonly splitTerminalText: boolean;
  readonly terminalChunks: ReturnType<typeof createTerminalBuffer>;
  readonly responseId: { value: string | null };
  consumeBytes(
    bytes: Uint8Array,
    flush: boolean,
    target: Uint8Array[],
    options: ConsumeEventsOptions,
  ): Promise<void>;
  finalizeTerminalChunks(signal: AbortSignal): Promise<Iterable<Uint8Array>>;
  completeBufferedStream(options: {
    readonly chunks: Uint8Array[];
    readonly headers: Record<string, string>;
    readonly ttftMs?: number | undefined;
    readonly policyError?: PolicyBlockError | null | undefined;
    readonly beforeSettle?: (() => void) | undefined;
  }): Promise<AttemptResult>;
};

export function createConversationStreamPipeline(
  input: HandleStreamInput,
): ConversationStreamPipeline {
  const { deps, ctx, candidate, prepared, upstreamStatus } = input;
  const { decoded } = ctx;
  const targetProtocol = decoded.operation as Protocol;
  const sourceProtocol = prepared.upstreamProtocol ?? targetProtocol;
  const includeChatUsage = readIncludeChatUsage(targetProtocol, decoded.clientBody);

  const decoder = prepared.streamFraming.createDecoder();
  const responseId = { value: null as string | null };
  const observeMetrics = input.accounting.openStreamMetrics(candidate, input.primaryCandidate);
  const policy = createStreamResponsePolicy({
    protocol: targetProtocol,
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
  const providerStream = createProviderStream({
    source: sourceProtocol,
    target: targetProtocol,
    usageDialect: prepared.usageDialect,
    model: candidate.model.publicId,
    overrides: prepared.mergedOverrides,
    upstreamStatus,
    eagerInputTools: prepared.eagerInputTools,
    toolBindings: prepared.toolBindings,
    toolNames: prepared.toolNames,
    thinkingDisplay: prepared.thinkingDisplay,
    includeChatUsage,
    splitTerminalText: !policy.active && candidate.route.binding.conversionMode === "compat",
    estimatedInputTokens: decoded.estimatedInputTokens,
    candidates: decoded.candidates,
    maxAggregateBytes: deps.config.maxBodyBytes,
    observeResponse(body) {
      if (observeMetrics) {
        observeMetrics(body);
        observeMetrics(nestedStreamPayload(body, sourceProtocol));
      }
      responseId.value ??= extractStreamResponseId(body);
    },
  });
  const terminalChunks = createTerminalBuffer();
  let splitTerminalText = false;
  let pendingSplitText: Uint8Array | undefined;

  const consumeBytes = async (
    bytes: Uint8Array,
    flush: boolean,
    target: Uint8Array[],
    options: ConsumeEventsOptions,
  ): Promise<void> => {
    const { allowFallback, onOutputBytes, catchPolicyBlock } = options;
    const { events, error } = decoder.read(bytes, flush);
    for (let i = 0; i < events.length && !providerStream.ended; i++) {
      const frame = providerStream.consume(events[i]!, allowFallback);
      const hold = frame.terminal || providerStream.holdTerminal;
      const chunks = frame.chunks;
      for (let j = 0; j < chunks.length; j++) {
        const chunk = chunks[j]!;
        if (hold && frame.splitTerminalText && j === 0) {
          splitTerminalText = true;
          const limit = requestedOutputLimit(ctx.admitted, decoded);
          if (
            limit !== undefined &&
            measureDeliveredOutput(providerStream.targetOutput).upperBound > limit
          ) {
            onOutputBytes?.(chunk.byteLength);
            pendingSplitText = chunk;
            continue;
          }
        } else if (hold) {
          onOutputBytes?.(chunk.byteLength);
          terminalChunks.push(chunk);
          continue;
        }
        if (!policy.active) {
          onOutputBytes?.(chunk.byteLength);
          target.push(chunk);
          continue;
        }
        if (catchPolicyBlock?.error) continue;
        try {
          const processed = await policy.consumeChunk(chunk, false);
          for (let k = 0; k < processed.length; k++) {
            const out = processed[k]!;
            onOutputBytes?.(out.byteLength);
            target.push(out);
          }
        } catch (err) {
          if (catchPolicyBlock && err instanceof PolicyBlockError) {
            catchPolicyBlock.error = err;
          } else {
            throw err;
          }
        }
      }
    }
    if (error && !providerStream.ended) throw error;
    if (
      pendingSplitText &&
      (providerStream.ended || flush) &&
      providerStream.billingEvidence().finalOutputUsage &&
      !providerStream.usageConflict
    ) {
      target.push(pendingSplitText);
      pendingSplitText = undefined;
    }
  };

  let answer: StreamAnswer | undefined;
  const finalAnswer = () => (answer ??= readStreamAnswer(ctx, providerStream, true));

  const finalizeTerminalChunks = async (signal: AbortSignal): Promise<Iterable<Uint8Array>> => {
    const finalized = providerStream.finalize(() => finalAnswer().usage);
    for (const chunk of finalized) terminalChunks.push(chunk);
    if (!policy.active)
      return pendingSplitText ? [pendingSplitText, ...terminalChunks] : terminalChunks;
    const collected: Uint8Array[] = [];
    for (const chunk of terminalChunks) {
      for (const processed of await policy.consumeChunk(chunk, true)) {
        collected.push(processed);
      }
    }
    for (const flushed of await policy.finalize(signal)) {
      collected.push(flushed);
    }
    return collected;
  };

  const completeBufferedStream = async (options: {
    readonly chunks: Uint8Array[];
    readonly headers: Record<string, string>;
    readonly ttftMs?: number | undefined;
    readonly policyError?: PolicyBlockError | null | undefined;
    readonly beforeSettle?: (() => void) | undefined;
  }): Promise<AttemptResult> => {
    const { chunks, headers, beforeSettle } = options;
    providerStream.assertComplete();
    let policyError = options.policyError ?? null;
    if (!policyError) {
      try {
        const finalOut = await finalizeTerminalChunks(ctx.clientSignal);
        for (const chunk of finalOut) chunks.push(chunk);
      } catch (err) {
        if (err instanceof PolicyBlockError) policyError = err;
        else throw err;
      }
    }
    beforeSettle?.();

    const finalizeStart = performance.now();
    try {
      await settleAnswer({
        ...input,
        ...finalAnswer(),
        latencyMs: finalizeStart - input.attemptStartedAtMs,
        ...(options.ttftMs !== undefined && options.ttftMs > 0 ? { ttftMs: options.ttftMs } : {}),
        responseId: responseId.value,
        failure: policyError ?? (ctx.clientSignal.aborted ? CLIENT_ABORTED : undefined),
      });
    } finally {
      deps.metrics.recordPhase("stream_finalize", performance.now() - finalizeStart);
    }

    if (policyError) {
      return blockedAnswer(ctx, input.candidate, policyError);
    }
    const body = decoded.geminiStreamJsonArray
      ? encodeGeminiJsonArrayStream(chunks)
      : concatChunks(chunks);
    const response = new Response(body as BodyInit, { status: 200, headers });
    if (body.byteLength && providerStream.hasTargetOutput && !ctx.clientSignal.aborted) {
      deps.metrics.recordPhase("first_output", performance.now() - ctx.startedAtMs);
    }
    return { kind: "response", response };
  };

  return {
    providerStream,
    policy,
    terminalChunks,
    get splitTerminalText() {
      return splitTerminalText;
    },
    responseId,
    consumeBytes,
    finalizeTerminalChunks,
    completeBufferedStream,
  };
}
