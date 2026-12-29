import { UpstreamPreDispatchError } from "@gateway/contracts";
import type { RequestAccounting } from "../inference/accounting.ts";
import { createAttemptBudget } from "../inference/attempt/budget.ts";
import { getCachedKeySigner } from "../inference/ai.ts";
import {
  applyRetryHealthEffects,
  classifyUpstreamRefusal,
  exhaustedError,
  networkFailure,
  openAttempt,
  reachedAttemptLimit,
} from "../inference/attempt/lifecycle.ts";
import { endInterruptedRequest, endRequest, recordAttempt } from "../inference/attempt/outcome.ts";
import { describeError } from "../inference/failures.ts";
import type { AttemptRetrySignal, GatewayDeps, RequestContext } from "../inference/types.ts";
import {
  readUpstreamError,
  readUpstreamHead,
  relayUpstreamError,
} from "../inference/upstream-result.ts";
import { sendUpstreamFast } from "../inference/upstream-send.ts";
import type { DispatchCandidate } from "../routing.ts";
import type { ServiceCall } from "./call.ts";
import { relayServiceAnswer, ServiceUpstreamReadError } from "./relay.ts";

const FORWARDED_HEADERS = [
  "accept",
  "accept-language",
  "content-encoding",
  "content-language",
  "content-type",
  "idempotency-key",
  "range",
] as const;

async function prepareServiceRequest(
  deps: GatewayDeps,
  { decoded }: RequestContext,
  { route, channelKey }: DispatchCandidate,
  { endpoint, path, search, body }: ServiceCall,
  signal: AbortSignal,
) {
  const { baseUrl, resolvedProvider } = route.channel;
  const { auth, extra_headers } = resolvedProvider.provider.config;
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  url.search = search;
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = decoded.clientHeaders.get(name);
    if (value !== null) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(extra_headers ?? {})) headers.set(name, value);
  const { method } = endpoint;
  await getCachedKeySigner(channelKey, deps.vertexTokens).sign(
    auth,
    { url, method, headers, body },
    signal,
  );
  return {
    url,
    init: {
      method,
      headers: Object.fromEntries(headers.entries()),
      ...(body.byteLength > 0 ? { body: body as BodyInit } : {}),
      signal,
      dispatchDeadline: performance.now() + deps.config.connectTimeoutMs,
    },
  };
}

export async function dispatchService(input: {
  readonly deps: GatewayDeps;
  readonly ctx: RequestContext;
  readonly accounting: RequestAccounting;
  readonly call: ServiceCall;
  readonly candidates: readonly DispatchCandidate[];
}): Promise<Response> {
  const { deps, ctx, accounting, call, candidates } = input;
  const { maxBodyBytes } = deps.config;
  const budget = createAttemptBudget(deps, ctx, accounting, candidates[0]);
  let last: AttemptRetrySignal | undefined;
  let upstreamAttempts = 0;

  for (const candidate of candidates) {
    if (reachedAttemptLimit(candidate, upstreamAttempts)) break;
    const scope = { ctx, accounting, candidate };
    const interrupted = await endInterruptedRequest(scope);
    if (interrupted) return interrupted;
    if (!(await budget.reserve(candidate))) continue;
    const attemptStartedAtMs = performance.now();
    const attempt = openAttempt(ctx, deps.config.firstContentTimeoutMs);
    let executed = false;
    let upstreamResponded = false;
    try {
      const { url, init } = await prepareServiceRequest(deps, ctx, candidate, call, attempt.signal);
      if (ctx.clientSignal.aborted) throw ctx.clientSignal.reason;
      attempt.outliveClient(false);
      executed = true;
      upstreamAttempts++;
      const result = await sendUpstreamFast(deps, url, init);
      upstreamResponded = true;
      const { status, headers, contentType } = readUpstreamHead(result);
      if (status >= 200 && status < 300)
        return await relayServiceAnswer({ ...scope, deps, result, attempt, attemptStartedAtMs });

      if (status < 400) {
        if (!result.fast) await result.response.body?.cancel().catch(() => undefined);
        return await endRequest(
          scope,
          {
            status: 502,
            code: "upstream_redirect",
            message: `Upstream returned HTTP ${status}`,
          },
          { attemptStartedAtMs },
        );
      }

      let bytes: Uint8Array | undefined;
      let refusal: AttemptRetrySignal | undefined;
      try {
        bytes = await readUpstreamError(result, maxBodyBytes, attempt.signal);
      } catch (error) {
        if (ctx.clientSignal.aborted || ctx.drainSignal.aborted) throw error;
        const statusRefusal = classifyUpstreamRefusal({
          status,
          headers,
          body: new Uint8Array(0),
        });
        if (!statusRefusal) {
          throw new ServiceUpstreamReadError(
            error instanceof Error ? error.message : "Failed to read upstream error response",
            "upstream_read_failed",
            { cause: error },
          );
        }
        refusal = statusRefusal;
      }
      if (refusal === undefined) {
        refusal = classifyUpstreamRefusal({ status, headers, body: bytes! });
        if (!refusal) {
          return await endRequest(
            scope,
            {
              status,
              code: `upstream_client_${status}`,
              message: `Upstream returned HTTP ${status}`,
            },
            {
              attemptStartedAtMs,
              response: relayUpstreamError({
                operation: "services",
                requestId: ctx.requestId,
                channelName: candidate.route.channel.name,
                status,
                contentType,
                bytes: bytes!,
              }),
            },
          );
        }
      }
      last = refusal;
    } catch (error) {
      if (accounting.isFinalized) throw error;
      const cancelled = await endInterruptedRequest(scope, attemptStartedAtMs);
      if (cancelled) return cancelled;
      if (upstreamResponded && !(error instanceof ServiceUpstreamReadError)) {
        const failure = describeError(error);
        recordAttempt(ctx, candidate, {
          status: failure.status,
          latencyMs: performance.now() - attemptStartedAtMs,
          errorCode: failure.code,
        });
        await accounting.releaseOnFailure({
          candidate,
          latencyMs: performance.now() - ctx.decoded.startedAtMs,
          errorCode: failure.code,
        });
        throw error;
      }
      if (error instanceof UpstreamPreDispatchError) executed = false;
      last =
        error instanceof ServiceUpstreamReadError && error.code === "invalid_upstream"
          ? {
              kind: "retry",
              status: 502,
              code: error.code,
              message: error.message,
              reason: "invalid_answer",
            }
          : networkFailure(attempt.signal.aborted ? attempt.signal.reason : error);
    } finally {
      attempt.release();
    }
    recordAttempt(ctx, candidate, {
      status: last.status,
      latencyMs: performance.now() - attemptStartedAtMs,
      retryKind: last.reason,
      errorCode: last.code,
    });
    applyRetryHealthEffects(deps, candidate, last);
    if (executed && !call.endpoint.retrySafe) break;
  }

  await accounting.releaseOnFailure({
    candidate: candidates[0],
    latencyMs: performance.now() - ctx.decoded.startedAtMs,
    errorCode: budget.rejection?.code ?? last?.code ?? "no_healthy_channel",
  });
  throw budget.rejection ?? exhaustedError(last);
}
