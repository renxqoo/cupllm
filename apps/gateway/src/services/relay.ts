import { ModelError, type Usage } from "@gateway/ai/values";
import { GatewayError, readBounded, type FastUpstreamResult } from "@gateway/contracts";
import { reportSystemEvent } from "@gateway/db";
import type { RequestFailure } from "../error-response.ts";
import type { openAttempt } from "../inference/attempt/lifecycle.ts";
import {
  recordFinalAttempt,
  settleAnswer,
  type AttemptScope,
} from "../inference/attempt/outcome.ts";
import {
  buildBaseResponseHeaders,
  buildCostHeaders,
  isJsonContentType,
  sanitizeRelayedHeaderValue,
  sanitizeUpstreamContentType,
} from "../inference/response-headers.ts";
import { createStreamCheckpoints } from "../inference/attempt/response/stream-checkpoint.ts";
import { createStreamReadGuard } from "../inference/attempt/response/stream-idle-wheel.ts";
import {
  BILLING_UNAVAILABLE,
  CLIENT_ABORTED,
  GATEWAY_DRAINING,
  HOLD_EXHAUSTED,
} from "../inference/failures.ts";
import type { GatewayDeps } from "../inference/types.ts";
import {
  readUpstreamHead,
  readUpstreamHeader,
  type UpstreamHeaders,
} from "../inference/upstream-result.ts";
import { parseJsonBody } from "./call.ts";

const RELAYED_HEADERS = [
  "accept-ranges",
  "content-disposition",
  "content-language",
  "content-range",
  "etag",
  "last-modified",
] as const;

const ONE_CALL: Usage = { requests: "1", input_tokens: "0", output_tokens: "0" };

type RelayInput = AttemptScope & {
  readonly deps: GatewayDeps;
  readonly result: FastUpstreamResult;
  readonly attempt: ReturnType<typeof openAttempt>;
  readonly attemptStartedAtMs: number;
};

function answerHeaders({ ctx, candidate }: AttemptScope, upstream: UpstreamHeaders, type: string) {
  const headers = buildBaseResponseHeaders({
    ctx,
    candidate,
    contentType: sanitizeUpstreamContentType(type),
  });
  for (const name of RELAYED_HEADERS) {
    const value = sanitizeRelayedHeaderValue(readUpstreamHeader(upstream, name));
    if (value !== null) headers[name] = value;
  }
  return headers;
}

export class ServiceUpstreamReadError extends Error {
  constructor(
    message: string,
    readonly code: "upstream_read_failed" | "invalid_upstream",
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export async function relayServiceAnswer(input: RelayInput): Promise<Response> {
  const { deps, ctx, result, attempt, attemptStartedAtMs } = input;
  const { status, headers: upstream, contentType } = readUpstreamHead(result);
  const headers = answerHeaders(input, upstream, contentType);
  const responseHeaders = new Headers(headers);
  const json = isJsonContentType(contentType);
  const empty = status === 204 || status === 205;
  if (!result.fast && !json && !empty && result.response.body)
    return streamAnswer(input, result.response.body, status, responseHeaders);

  attempt.detachClient();
  const { maxBodyBytes } = deps.config;
  let bytes: Uint8Array;
  if (result.fast) {
    if (result.body.byteLength > maxBodyBytes) {
      throw new ServiceUpstreamReadError(
        "Upstream response exceeds configured size limit",
        "invalid_upstream",
      );
    }
    bytes = result.body;
  } else {
    try {
      bytes = await readBounded(result.response.body, maxBodyBytes, attempt.signal);
    } catch (error) {
      const tooLarge = error instanceof ModelError && error.code === "body_too_large";
      throw new ServiceUpstreamReadError(
        tooLarge
          ? "Upstream response exceeds configured size limit"
          : error instanceof Error
            ? error.message
            : "Failed to read upstream response",
        tooLarge ? "invalid_upstream" : "upstream_read_failed",
        { cause: error },
      );
    }
  }
  const { customerCostAtoms } = await settleAnswer({
    ...input,
    usage: ONE_CALL,
    ...(ctx.clientSignal.aborted ? { failure: CLIENT_ABORTED } : {}),
    responseBody: json ? parseJsonBody(contentType, bytes) : undefined,
    latencyMs: performance.now() - attemptStartedAtMs,
    status,
  });
  for (const [key, value] of Object.entries(buildCostHeaders(ctx, customerCostAtoms))) {
    responseHeaders.set(key, value);
  }
  return new Response(empty ? null : (bytes as BodyInit), { status, headers: responseHeaders });
}

function streamAnswer(
  input: RelayInput,
  body: ReadableStream<Uint8Array>,
  status: number,
  headers: Headers,
): Response {
  const { deps, ctx, accounting, candidate, attempt, attemptStartedAtMs } = input;
  attempt.release();
  const ttftMs = performance.now() - attemptStartedAtMs;
  const reader = body.getReader();
  const guard = createStreamReadGuard({
    reader,
    clientSignal: ctx.clientSignal,
    drainSignal: ctx.drainSignal,
    abortUpstream: attempt.abort,
  });
  const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
  ctx.handoffStreamLifecycle(finished);
  deps.metrics.incrementActiveStreams();

  let closing: Promise<void> | undefined;
  let answered = false;
  const close = (failure?: RequestFailure): Promise<void> => {
    const saved = checkpoints.close();
    closing ??= (async () => {
      const latencyMs = performance.now() - attemptStartedAtMs;
      try {
        interruption.removeEventListener("abort", interrupt);
        guard.dispose();
        await Promise.all([saved, reader.cancel().catch(() => undefined)]);
        reader.releaseLock();
        if (answered || !failure || failure === CLIENT_ABORTED) {
          await settleAnswer({
            ...input,
            usage: ONE_CALL,
            latencyMs,
            ttftMs,
            status,
            failure,
          });
          return;
        }
        if (
          failure !== GATEWAY_DRAINING &&
          failure !== BILLING_UNAVAILABLE &&
          failure !== HOLD_EXHAUSTED
        )
          deps.router.recordChannelFailure(candidate.route.channelId);
        await accounting.releaseOnFailure({
          candidate,
          latencyMs,
          errorCode: failure.code,
        });
        recordFinalAttempt(ctx, candidate, { failure, latencyMs, ttftMs });
      } finally {
        deps.metrics.decrementActiveStreams();
        finish();
      }
    })();
    return closing;
  };

  const interruption = AbortSignal.any([ctx.clientSignal, ctx.drainSignal]);
  let interrupt: () => void;
  let stop: (failure: RequestFailure) => void;
  const checkpoints = createStreamCheckpoints({
    deps,
    accounting,
    answer: () => ({
      candidate,
      usage: ONE_CALL,
      latencyMs: performance.now() - attemptStartedAtMs,
      ttftMs,
    }),
    stop: (failure) => stop(failure),
    onBackgroundRetry: (failure, attempt) => {
      reportSystemEvent(deps.db, {
        service: "gateway",
        code: "stream_checkpoint_retry",
        subject: ctx.apiKey.organizationId,
        error: failure.message,
        detail: {
          request_id: ctx.requestId,
          attempt,
          error_code: failure.code,
        },
      });
    },
  });
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      stop = (failure) => {
        if (closing) return;
        void close(failure).catch(reportSettlement);
        controller.error(new GatewayError(failure.status, failure.code, failure.message));
      };
      interrupt = () => {
        if (closing) return;
        const failure = ctx.clientSignal.aborted ? CLIENT_ABORTED : GATEWAY_DRAINING;
        void close(failure).catch(reportSettlement);
        controller.error(interruption.reason);
      };
      if (interruption.aborted) interrupt();
      else interruption.addEventListener("abort", interrupt, { once: true });
    },
    async pull(controller) {
      if (closing) return;
      try {
        const { done, value } = answered
          ? await guard.read(deps.config.streamIdleTimeoutMs)
          : await guard.readFirst(attemptStartedAtMs + deps.config.firstContentTimeoutMs);
        if (closing) return;
        if (!done) {
          if (!answered) {
            const failure = await checkpoints.save();
            if (closing) return;
            if (failure) return stop(failure);
            answered = true;
          }
          controller.enqueue(value);
          return;
        }
      } catch (error) {
        if (closing) return;
        const known = error instanceof ModelError || error instanceof GatewayError;
        const failure = {
          status: known ? error.status : 502,
          code: known ? error.code : "upstream_stream_error",
          message: error instanceof Error ? error.message : "Upstream stream error",
        };
        await close(ctx.clientSignal.aborted ? CLIENT_ABORTED : failure).catch(reportSettlement);
        controller.error(error);
        return;
      }
      try {
        await close();
        controller.close();
      } catch (error) {
        reportSettlement(error);
        controller.error(error);
      }
    },
    async cancel() {
      await close(CLIENT_ABORTED).catch(reportSettlement);
    },
  });

  function reportSettlement(error: unknown): void {
    reportSystemEvent(deps.db, {
      service: "gateway",
      code: "stream_settlement_failed",
      subject: ctx.apiKey.organizationId,
      error,
      detail: { request_id: ctx.requestId },
    });
  }
  return new Response(readable, { status, headers });
}
