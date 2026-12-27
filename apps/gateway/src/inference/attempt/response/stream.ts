import {
  createProviderStream,
  extractStreamResponseId,
  readIncludeChatUsage,
  createTerminalBuffer,
  encodeGeminiJsonArrayStream,
  type PreparedUpstreamRequest,
  type ProviderStream,
  type SSEEvent,
} from "@gateway/ai";
import { isConversationalOperation, ModelError, type Protocol } from "@gateway/ai/values";
import type { AttemptResult } from "../../types.ts";
import { CLIENT_ABORTED } from "../../failures.ts";
import { DISCONNECT_GRACE_MS } from "../lifecycle.ts";
import { settleAnswer } from "../outcome.ts";
import { createStreamReadGuard } from "./stream-idle-wheel.ts";
import { createStreamResponsePolicy, PolicyBlockError } from "./stream-policy.ts";
import { createConversationReadableStream } from "./stream-readable.ts";
import {
  baseStreamHeaders,
  blockedAnswer,
  concatChunks,
  EMPTY_BYTES,
  endBrokenAnswer,
  handlePreFirstByteError,
  handleRelayStream,
  hasBillableEvidence,
  readStreamAnswer,
  settleAbandonedAnswer,
  type HandleStreamInput,
} from "./stream-relay.ts";

export type { HandleStreamInput } from "./stream-relay.ts";

function openConversationProviderStream(input: {
  sourceProtocol: Protocol;
  targetProtocol: Protocol;
  usageDialect: PreparedUpstreamRequest["usageDialect"];
  modelPublicId: string;
  overrides: PreparedUpstreamRequest["mergedOverrides"];
  upstreamStatus: number;
  eagerInputTools: PreparedUpstreamRequest["eagerInputTools"];
  toolBindings: PreparedUpstreamRequest["toolBindings"];
  toolNames: PreparedUpstreamRequest["toolNames"];
  thinkingDisplay: PreparedUpstreamRequest["thinkingDisplay"];
  includeChatUsage: boolean;
  estimatedInputTokens: number;
  candidates: number;
  maxAggregateBytes: number;
}): {
  providerStream: ProviderStream;
  responseId: { value: string | null };
} {
  const responseId = { value: null as string | null };
  const streamOptions: Parameters<typeof createProviderStream>[0] = {
    source: input.sourceProtocol,
    target: input.targetProtocol,
    usageDialect: input.usageDialect,
    model: input.modelPublicId,
    overrides: input.overrides,
    upstreamStatus: input.upstreamStatus,
    eagerInputTools: input.eagerInputTools,
    toolBindings: input.toolBindings,
    toolNames: input.toolNames,
    thinkingDisplay: input.thinkingDisplay,
    includeChatUsage: input.includeChatUsage,
    estimatedInputTokens: input.estimatedInputTokens,
    candidates: input.candidates,
    maxAggregateBytes: input.maxAggregateBytes,
    observeResponse: (body) => {
      if (responseId.value === null) {
        const extracted = extractStreamResponseId(body);
        if (extracted !== null) {
          responseId.value = extracted;
          delete streamOptions.observeResponse;
        }
      }
    },
  };
  return {
    providerStream: createProviderStream(streamOptions),
    responseId,
  };
}

async function handleConversationStream(input: HandleStreamInput): Promise<AttemptResult> {
  const {
    deps,
    ctx,
    accounting,
    candidate,
    prepared,
    fastResult,
    upstreamStatus,
    attemptStartedAtMs,
    abortUpstream,
  } = input;
  const { decoded } = ctx;
  const targetProtocol = decoded.operation as Protocol;
  const sourceProtocol = prepared.upstreamProtocol ?? targetProtocol;
  const includeChatUsage = readIncludeChatUsage(targetProtocol, decoded.clientBody);
  const estimatedInputTokens = decoded.estimatedInputTokens;

  const decoder = prepared.streamFraming.createDecoder();
  const { providerStream, responseId } = openConversationProviderStream({
    sourceProtocol,
    targetProtocol,
    usageDialect: prepared.usageDialect,
    modelPublicId: candidate.model.publicId,
    overrides: prepared.mergedOverrides,
    upstreamStatus,
    eagerInputTools: prepared.eagerInputTools,
    toolBindings: prepared.toolBindings,
    toolNames: prepared.toolNames,
    thinkingDisplay: prepared.thinkingDisplay,
    includeChatUsage,
    estimatedInputTokens,
    candidates: decoded.candidates,
    maxAggregateBytes: deps.config.maxBodyBytes,
  });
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
  const policyActive = policy.active;
  const headers = baseStreamHeaders(ctx, candidate, prepared.droppedFields);

  if (fastResult.fast) {
    const outChunks: Uint8Array[] = [];
    let policyError: PolicyBlockError | null = null;
    try {
      const { events, error } = decoder.read(fastResult.body, true);
      const terminalChunks = createTerminalBuffer();
      for (let i = 0; i < events.length; i++) {
        const frame = providerStream.consume(events[i]!, true);
        const hold = frame.terminal || providerStream.holdTerminal;
        const chunks = frame.chunks;
        for (let j = 0; j < chunks.length; j++) {
          const chunk = chunks[j]!;
          if (hold) terminalChunks.push(chunk);
          else if (!policyActive) {
            outChunks.push(chunk);
          } else if (!policyError) {
            try {
              for (const processed of await policy.consumeChunk(chunk, false)) {
                outChunks.push(processed);
              }
            } catch (err) {
              if (err instanceof PolicyBlockError) policyError = err;
              else throw err;
            }
          }
        }
      }
      if (error) throw error;
      providerStream.assertComplete();
      const answer = readStreamAnswer(ctx, providerStream, true);
      if (!policyError) {
        try {
          const finalized = providerStream.finalize(answer.usage);
          terminalChunks.push(...finalized);
          if (!policyActive) {
            for (const chunk of terminalChunks) outChunks.push(chunk);
          } else {
            for (const chunk of terminalChunks) {
              for (const processed of await policy.consumeChunk(chunk, true)) {
                outChunks.push(processed);
              }
            }
            for (const flushed of await policy.finalize(ctx.clientSignal)) {
              outChunks.push(flushed);
            }
          }
        } catch (err) {
          if (err instanceof PolicyBlockError) policyError = err;
          else throw err;
        }
      }

      const latencyMs = performance.now() - attemptStartedAtMs;
      await settleAnswer({
        ...input,
        ...answer,
        latencyMs,
        responseId: responseId.value,
        failure: policyError ?? (ctx.clientSignal.aborted ? CLIENT_ABORTED : undefined),
      });

      if (policyError) {
        return blockedAnswer(ctx, candidate, policyError);
      }
      const fastBody = decoded.geminiStreamJsonArray
        ? encodeGeminiJsonArrayStream(outChunks)
        : concatChunks(outChunks);
      return {
        kind: "response",
        response: new Response(fastBody as BodyInit, { status: 200, headers }),
      };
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
        error: policyError ?? error,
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
  const terminalChunks = createTerminalBuffer();
  let upstreamDone = false;
  let sawFirstByte = false;
  let ttftMs = 0;

  let initialBytes = 0;
  const consumeInitialEvents = async (events: readonly SSEEvent[]) => {
    for (const event of events) {
      const frame = providerStream.consume(event, !sawFirstByte);
      const hold = frame.terminal || providerStream.holdTerminal;
      for (const chunk of frame.chunks) {
        if (hold) {
          terminalChunks.push(chunk);
          continue;
        }
        const output = policyActive ? await policy.consumeChunk(chunk, false) : [chunk];
        for (const processed of output) {
          initialBytes += processed.byteLength;
          if (initialBytes > deps.config.maxBodyBytes)
            throw new ModelError(502, "stream_interrupted", "Upstream initial frames exceed limit");
          initialOutChunks.push(processed);
        }
      }
    }
    if (
      !sawFirstByte &&
      (initialOutChunks.length > 0 || (!policyActive && terminalChunks.length > 0)) &&
      hasBillableEvidence(providerStream)
    ) {
      sawFirstByte = true;
      ttftMs = performance.now() - attemptStartedAtMs;
    }
  };

  try {
    const firstByteDeadlineMs = attemptStartedAtMs + deps.config.firstContentTimeoutMs;
    while (!sawFirstByte) {
      const readRes = await readGuard.readFirst(firstByteDeadlineMs);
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
      providerStream.assertComplete();
      const answer = readStreamAnswer(ctx, providerStream, true);
      let policyError: PolicyBlockError | null = null;
      try {
        const finalized = providerStream.finalize(answer.usage);
        terminalChunks.push(...finalized);
        if (!policyActive) {
          for (const chunk of terminalChunks) {
            initialOutChunks.push(chunk);
          }
        } else {
          for (const chunk of terminalChunks) {
            for (const processed of await policy.consumeChunk(chunk, true)) {
              initialOutChunks.push(processed);
            }
          }
          for (const flushed of await policy.finalize(ctx.clientSignal)) {
            initialOutChunks.push(flushed);
          }
        }
      } catch (err) {
        if (err instanceof PolicyBlockError) policyError = err;
        else throw err;
      }
      reader.releaseLock();

      const latencyMs = performance.now() - attemptStartedAtMs;
      await settleAnswer({
        ...input,
        ...answer,
        latencyMs,
        ttftMs: ttftMs > 0 ? ttftMs : latencyMs,
        responseId: responseId.value,
        failure: policyError ?? (ctx.clientSignal.aborted ? CLIENT_ABORTED : undefined),
      });

      if (policyError) {
        return blockedAnswer(ctx, candidate, policyError);
      }
      const doneBody = decoded.geminiStreamJsonArray
        ? encodeGeminiJsonArrayStream(initialOutChunks)
        : concatChunks(initialOutChunks);
      return {
        kind: "response",
        response: new Response(doneBody as BodyInit, {
          status: 200,
          headers,
        }),
      };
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
      decoder,
      providerStream,
      policy,
      initialOutChunks,
      terminalChunks,
      responseId,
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
