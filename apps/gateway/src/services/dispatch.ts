import { GatewayError, UpstreamPreDispatchError } from "@gateway/contracts";
import type { CompiledSnapshot } from "@gateway/kernel";
import type { RequestAccounting } from "../inference/accounting.ts";
import { getCachedKeySigner } from "../inference/ai.ts";
import {
  applyRetryHealthEffects,
  classifyUpstreamRefusal,
  exhaustedError,
  networkFailure,
  openAttempt,
} from "../inference/attempt/lifecycle.ts";
import { endInterruptedRequest, endRequest, recordAttempt } from "../inference/attempt/outcome.ts";
import type { AttemptRetrySignal, GatewayDeps, RequestContext } from "../inference/types.ts";
import {
  readUpstreamError,
  readUpstreamHead,
  relayUpstreamError,
} from "../inference/upstream-result.ts";
import type { DispatchCandidate } from "../routing.ts";
import type { CatalogModel } from "../snapshot-types.ts";
import type { ServiceCall } from "./call.ts";
import { relayServiceAnswer } from "./relay.ts";

const FORWARDED_HEADERS = [
  "accept",
  "accept-language",
  "content-encoding",
  "content-language",
  "content-type",
  "idempotency-key",
  "range",
] as const;

function pricesServiceCall(snapshot: CompiledSnapshot | null, model: CatalogModel): boolean {
  if (!snapshot) return false;
  const { formula, raw, activeDimensions } = snapshot.card;
  return formula ? raw.model === model.publicId : activeDimensions.includes("requests");
}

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
  const { deps, ctx, accounting, call } = input;
  const candidates = input.candidates.filter((candidate) =>
    pricesServiceCall(accounting.getCustomerSnapshot(candidate), candidate.model),
  );
  if (candidates.length === 0)
    throw new GatewayError(422, "service_not_priced", "This service endpoint has no price");
  const { allowPrivateUpstream, privateUpstreamCidrs, maxBodyBytes } = deps.config;
  let last: AttemptRetrySignal | undefined;

  for (const candidate of candidates) {
    const scope = { ctx, accounting, candidate };
    const interrupted = await endInterruptedRequest(scope);
    if (interrupted) return interrupted;
    const attemptStartedAtMs = performance.now();
    const attempt = openAttempt(ctx, deps.config.firstContentTimeoutMs);
    let executed = false;
    try {
      const { url, init } = await prepareServiceRequest(deps, ctx, candidate, call, attempt.signal);
      executed = true;
      const result = await deps.transport.fetchFast(
        url,
        init,
        allowPrivateUpstream,
        privateUpstreamCidrs,
      );
      const { status, headers, contentType } = readUpstreamHead(result);
      if (status >= 200 && status < 300)
        return await relayServiceAnswer({ ...scope, deps, result, attempt, attemptStartedAtMs });

      const bytes = await readUpstreamError(result, maxBodyBytes, attempt.signal);
      const refusal = classifyUpstreamRefusal({ status, headers, body: bytes });
      if (!refusal) {
        const redirected = status < 400;
        return await endRequest(
          scope,
          {
            status: redirected ? 502 : status,
            code: redirected ? "upstream_redirect" : `upstream_client_${status}`,
            message: `Upstream returned HTTP ${status}`,
          },
          {
            attemptStartedAtMs,
            ...(redirected
              ? {}
              : {
                  response: relayUpstreamError({
                    operation: "services",
                    requestId: ctx.requestId,
                    channelName: candidate.route.channel.name,
                    status,
                    contentType,
                    bytes,
                  }),
                }),
          },
        );
      }
      last = refusal;
    } catch (error) {
      if (accounting.isFinalized) throw error;
      const cancelled = await endInterruptedRequest(scope, attemptStartedAtMs);
      if (cancelled) return cancelled;
      if (error instanceof UpstreamPreDispatchError) executed = false;
      last = networkFailure(error);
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
    errorCode: last?.code ?? "no_healthy_channel",
  });
  throw exhaustedError(last);
}
