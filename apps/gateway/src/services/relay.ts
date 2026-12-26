import { ModelError, type Usage } from "@gateway/ai/values";
import { GatewayError, readBounded, type FastUpstreamResult } from "@gateway/contracts";
import { formatAtomsToDecimal } from "@gateway/kernel";
import type { RequestFailure } from "../error-response.ts";
import type { openAttempt } from "../inference/attempt/lifecycle.ts";
import {
  GATEWAY_DRAINING,
  recordFinalAttempt,
  settleAnswer,
  type AttemptScope,
} from "../inference/attempt/outcome.ts";
import { createStreamReadGuard } from "../inference/attempt/response/stream-idle-wheel.ts";
import { sanitizeUpstreamContentType, type GatewayDeps } from "../inference/types.ts";
import { readUpstreamHead, type UpstreamHeaders } from "../inference/upstream-result.ts";
import { buildRateLimitResponseHeaders } from "../rate-limit-headers.ts";
import { parseJsonBody } from "./call.ts";

const RELAYED_HEADERS = [
  "accept-ranges",
  "content-disposition",
  "content-language",
  "content-range",
  "etag",
  "last-modified",
] as const;

const disconnected = {
  charge: true,
  failure: { status: 499, code: "client_aborted", message: "Client disconnected" },
};

const ONE_CALL: Usage = { requests: "1", input_tokens: "0", output_tokens: "0" };

type RelayInput = AttemptScope & {
  readonly deps: GatewayDeps;
  readonly result: FastUpstreamResult;
  readonly attempt: ReturnType<typeof openAttempt>;
  readonly attemptStartedAtMs: number;
};

function answerHeaders({ ctx, candidate }: AttemptScope, upstream: UpstreamHeaders, type: string) {
  const source = upstream instanceof Headers ? upstream : new Headers(upstream);
  const headers: Record<string, string> = {
    "content-type": sanitizeUpstreamContentType(type),
    "x-request-id": ctx.requestId,
    "x-gateway-channel": candidate.route.channel.name,
    ...buildRateLimitResponseHeaders(ctx.admitted.rateLimit, false),
  };
  for (const name of RELAYED_HEADERS) {
    const value = source.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
}

export async function relayServiceAnswer(input: RelayInput): Promise<Response> {
  const { deps, ctx, result, attempt, attemptStartedAtMs } = input;
  const { status, headers: upstream, contentType } = readUpstreamHead(result);
  const headers = answerHeaders(input, upstream, contentType);
  const json = /^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType.trim());
  if (!result.fast && !json && result.response.body)
    return streamAnswer(input, result.response.body, status, headers);

  attempt.detachClient();
  const { maxBodyBytes } = deps.config;
  const bytes = result.fast
    ? result.body
    : await readBounded(result.response.body, maxBodyBytes, attempt.signal);
  const { customerCostAtoms } = await settleAnswer({
    ...input,
    usage: ONE_CALL,
    ...(ctx.clientSignal.aborted ? { failure: disconnected.failure } : {}),
    responseBody: json ? parseJsonBody(contentType, bytes) : undefined,
    latencyMs: performance.now() - attemptStartedAtMs,
    status,
  });
  const currency = ctx.apiKey.orgSettlementCurrency;
  headers["x-gateway-cost-decimal"] = formatAtomsToDecimal(customerCostAtoms, {
    currency,
    decimalsMap: ctx.snapshot.currencyDecimals,
  });
  headers["x-gateway-cost-currency"] = currency;
  const empty = status === 204 || status === 205;
  return new Response(empty ? null : (bytes as BodyInit), { status, headers });
}

function streamAnswer(
  input: RelayInput,
  body: ReadableStream<Uint8Array>,
  status: number,
  headers: Record<string, string>,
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
  const close = (outcome: { charge: boolean; failure?: RequestFailure }): Promise<void> => {
    closing ??= (async () => {
      const latencyMs = performance.now() - attemptStartedAtMs;
      const { charge, failure } = outcome;
      try {
        interruption.removeEventListener("abort", interrupt);
        guard.dispose();
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
        if (charge) {
          await settleAnswer({ ...input, usage: ONE_CALL, latencyMs, ttftMs, status, failure });
          return;
        }
        if (failure !== GATEWAY_DRAINING)
          deps.router.recordChannelFailure(candidate.route.channelId);
        await accounting.releaseOnFailure({
          candidate,
          latencyMs,
          errorCode: failure?.code ?? "upstream_stream_error",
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
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      interrupt = () => {
        if (closing) return;
        const outcome = ctx.clientSignal.aborted
          ? disconnected
          : { charge: false, failure: GATEWAY_DRAINING };
        void close(outcome).catch(reportSettlement);
        controller.error(interruption.reason);
      };
      if (interruption.aborted) interrupt();
      else interruption.addEventListener("abort", interrupt, { once: true });
    },
    async pull(controller) {
      if (closing) return;
      try {
        const { done, value } = await guard.read(deps.config.streamIdleTimeoutMs);
        if (closing) return;
        if (!done) {
          controller.enqueue(value);
          guard.pause();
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
        await close(ctx.clientSignal.aborted ? disconnected : { charge: false, failure }).catch(
          reportSettlement,
        );
        controller.error(error);
        return;
      }
      try {
        await close({ charge: true });
        controller.close();
      } catch (error) {
        reportSettlement(error);
        controller.error(error);
      }
    },
    async cancel() {
      await close(disconnected).catch(reportSettlement);
    },
  });

  function reportSettlement(error: unknown): void {
    console.error(
      JSON.stringify({
        service: "gateway",
        event: "stream_settlement_failed",
        requestId: ctx.requestId,
        organizationId: ctx.apiKey.organizationId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return new Response(readable, { status, headers });
}
