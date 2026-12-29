import {
  createProviderStream,
  createTerminalBuffer,
  encodeGeminiJsonArrayStream,
  extractStreamResponseId,
  readIncludeChatUsage,
  type PreparedUpstreamRequest,
  type ProviderStream,
  type SSEEvent,
} from "@gateway/ai";
import type { Protocol, Usage } from "@gateway/ai/values";
import { CLIENT_ABORTED } from "../../failures.ts";
import type { AttemptResult } from "../../types.ts";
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
} from "./stream-relay.ts";

export type ConsumeEventsOptions = {
  readonly allowFallback: boolean;
  readonly onOutputBytes?: ((byteLength: number) => void) | undefined;
  readonly catchPolicyBlock?: { error: PolicyBlockError | null } | undefined;
};

export type ConversationStreamPipeline = {
  readonly decoder: ReturnType<PreparedUpstreamRequest["streamFraming"]["createDecoder"]>;
  readonly providerStream: ProviderStream;
  readonly policy: StreamResponsePolicy;
  readonly policyActive: boolean;
  readonly terminalChunks: ReturnType<typeof createTerminalBuffer>;
  readonly responseId: { value: string | null };
  consumeEventsSync(
    events: readonly SSEEvent[],
    allowFallback: boolean,
    target: Uint8Array[],
  ): void;
  consumeEventsAsync(
    events: readonly SSEEvent[],
    target: Uint8Array[],
    options: ConsumeEventsOptions,
  ): Promise<void>;
  finalizeTerminalChunks(usage: Usage, signal: AbortSignal): Promise<Iterable<Uint8Array>>;
  completeBufferedStream(options: {
    readonly streamInput: HandleStreamInput;
    readonly chunks: Uint8Array[];
    readonly headers: Record<string, string>;
    readonly ttftMs?: number | undefined;
    readonly policyError?: PolicyBlockError | null | undefined;
    readonly beforeSettle?: (() => void) | undefined;
  }): Promise<AttemptResult>;
};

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

export function createConversationStreamPipeline(
  input: HandleStreamInput,
): ConversationStreamPipeline {
  const { deps, ctx, candidate, prepared, upstreamStatus } = input;
  const { decoded } = ctx;
  const targetProtocol = decoded.operation as Protocol;
  const sourceProtocol = prepared.upstreamProtocol ?? targetProtocol;
  const includeChatUsage = readIncludeChatUsage(targetProtocol, decoded.clientBody);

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
    estimatedInputTokens: decoded.estimatedInputTokens,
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
  const terminalChunks = createTerminalBuffer();

  const consumeEventsSync = (
    events: readonly SSEEvent[],
    allowFallback: boolean,
    target: Uint8Array[],
  ): void => {
    for (let i = 0; i < events.length; i++) {
      const frame = providerStream.consume(events[i]!, allowFallback);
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
    options: ConsumeEventsOptions,
  ): Promise<void> => {
    const { allowFallback, onOutputBytes, catchPolicyBlock } = options;
    for (let i = 0; i < events.length; i++) {
      const frame = providerStream.consume(events[i]!, allowFallback);
      const hold = frame.terminal || providerStream.holdTerminal;
      const chunks = frame.chunks;
      for (let j = 0; j < chunks.length; j++) {
        const chunk = chunks[j]!;
        if (hold) {
          onOutputBytes?.(chunk.byteLength);
          terminalChunks.push(chunk);
          continue;
        }
        if (!policyActive) {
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
  };

  const finalizeTerminalChunks = async (
    usage: Usage,
    signal: AbortSignal,
  ): Promise<Iterable<Uint8Array>> => {
    const finalized = providerStream.finalize(usage);
    terminalChunks.push(...finalized);
    if (!policyActive) return terminalChunks;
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
    readonly streamInput: HandleStreamInput;
    readonly chunks: Uint8Array[];
    readonly headers: Record<string, string>;
    readonly ttftMs?: number | undefined;
    readonly policyError?: PolicyBlockError | null | undefined;
    readonly beforeSettle?: (() => void) | undefined;
  }): Promise<AttemptResult> => {
    const { streamInput, chunks, headers, beforeSettle } = options;
    providerStream.assertComplete();
    const answer = readStreamAnswer(ctx, providerStream, true);
    let policyError = options.policyError ?? null;
    if (!policyError) {
      try {
        const finalOut = await finalizeTerminalChunks(answer.usage, ctx.clientSignal);
        for (const chunk of finalOut) chunks.push(chunk);
      } catch (err) {
        if (err instanceof PolicyBlockError) policyError = err;
        else throw err;
      }
    }
    beforeSettle?.();

    const latencyMs = performance.now() - streamInput.attemptStartedAtMs;
    await settleAnswer({
      ...streamInput,
      ...answer,
      latencyMs,
      ...(options.ttftMs !== undefined && options.ttftMs > 0 ? { ttftMs: options.ttftMs } : {}),
      responseId: responseId.value,
      failure: policyError ?? (ctx.clientSignal.aborted ? CLIENT_ABORTED : undefined),
    });

    if (policyError) {
      return blockedAnswer(ctx, streamInput.candidate, policyError);
    }
    const body = decoded.geminiStreamJsonArray
      ? encodeGeminiJsonArrayStream(chunks)
      : concatChunks(chunks);
    return {
      kind: "response",
      response: new Response(body as BodyInit, { status: 200, headers }),
    };
  };

  return {
    decoder,
    providerStream,
    policy,
    policyActive,
    terminalChunks,
    responseId,
    consumeEventsSync,
    consumeEventsAsync,
    finalizeTerminalChunks,
    completeBufferedStream,
  };
}
