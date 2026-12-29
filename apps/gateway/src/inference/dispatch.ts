import {
  bindingExtractsHostedTool,
  isRelaxableStaticProfileError,
  prepareUpstreamRequest,
  type PreparedUpstreamRequest,
} from "@gateway/ai";
import { isConversationalOperation, ModelError } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import { pricedRequestOptions, type CompiledSnapshot } from "@gateway/kernel";
import { createAttemptBudget } from "./attempt/budget.ts";
import { stripRoutingExtensions, type DispatchCandidate } from "../routing.ts";
import type { RequestAccounting } from "./accounting.ts";
import { getCachedKeySigner } from "./ai.ts";
import { endInterruptedRequest, endRequest, recordAttempt } from "./attempt/outcome.ts";
import {
  applyRetryHealthEffects,
  reachedAttemptLimit,
  resolveRouteTimeouts,
  classifyUpstreamRefusal,
  exhaustedError,
  networkFailure,
  openAttempt,
} from "./attempt/lifecycle.ts";
import { handleStreamResponse } from "./attempt/response/stream.ts";
import { handleUnaryResponse } from "./attempt/response/unary.ts";
import { describeError, isTerminalClientError } from "./failures.ts";
import { isJsonContentType, noteDroppedFields } from "./response-headers.ts";
import type {
  AttemptResult,
  AttemptRetrySignal,
  DecodedInferenceRequest,
  GatewayDeps,
  RequestContext,
} from "./types.ts";
import { readUpstreamError, readUpstreamHead, relayUpstreamError } from "./upstream-result.ts";
import { sendUpstreamFast } from "./upstream-send.ts";

const ROUTE_COMPATIBILITY_CODES = new Set([
  "billing_ceiling",
  "conversion_loss",
  "invalid_request",
  "unmetered_context",
  "unmetered_tool",
  "unsupported_capability",
]);

function isRouteCompatibilityError(error: unknown): error is ModelError {
  return (
    error instanceof ModelError &&
    (error.status === 400 || error.status === 422) &&
    ROUTE_COMPATIBILITY_CODES.has(error.code)
  );
}

function isSseContentType(contentType: string): boolean {
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mime === "text/event-stream" || mime === "application/vnd.amazon.eventstream";
}

function answersWithStream({ isStream, operation }: DecodedInferenceRequest, contentType: string) {
  if (!isStream) return false;
  if (isSseContentType(contentType)) return true;
  return isConversationalOperation(operation) && !isJsonContentType(contentType);
}

function authorizeHostedTools(
  { reservationMeasurement, operation, isStream }: RequestContext["decoded"],
  candidate: DispatchCandidate,
  { card }: CompiledSnapshot,
) {
  const { authorizedHostedTools, maxToolCalls, maxTotalToolCalls } = reservationMeasurement;
  if (!authorizedHostedTools?.size) return undefined;
  for (const tool of authorizedHostedTools)
    if (
      !card.activeDimensions.includes(tool) ||
      !bindingExtractsHostedTool(candidate.route.binding, operation, tool, isStream)
    )
      return undefined;
  return {
    allowedHostedTools: authorizedHostedTools,
    hostedToolLimits: {
      perDimension: maxToolCalls ?? {},
      ...(maxTotalToolCalls !== undefined ? { total: maxTotalToolCalls } : {}),
    },
  };
}

function authorizePricedOptions(
  { decoded, snapshot }: RequestContext,
  candidate: DispatchCandidate,
  customerSnapshot: CompiledSnapshot | null,
) {
  const { serviceTier, pricedAttributes = {} } = decoded;
  if (!customerSnapshot) return undefined;
  const hostedTools = authorizeHostedTools(decoded, candidate, customerSnapshot);
  if (serviceTier === undefined && !Object.keys(pricedAttributes).length) return hostedTools;
  const priced = pricedRequestOptions(
    snapshot.pricingPlan,
    candidate.model.publicId,
    customerSnapshot,
  );
  return {
    ...hostedTools,
    ...(serviceTier !== undefined && (serviceTier === "standard" || priced.has("service_tier"))
      ? { requiredServiceTier: serviceTier }
      : {}),
    requiredPricingAttributes: Object.fromEntries(
      Object.entries(pricedAttributes).filter(([key]) => priced.has(key)),
    ),
  };
}

export async function dispatchInference(input: {
  deps: GatewayDeps;
  ctx: RequestContext;
  accounting: RequestAccounting;
  candidates: readonly DispatchCandidate[];
  primaryCandidate?: DispatchCandidate | undefined;
  onAttempt?: ((candidate: DispatchCandidate) => void) | undefined;
}): Promise<Response> {
  const { deps, ctx, accounting, candidates, onAttempt } = input;
  const { decoded } = ctx;
  const primaryCandidate = input.primaryCandidate ?? candidates[0];
  const budget = createAttemptBudget(deps, ctx, accounting, primaryCandidate);
  const refusals: AttemptRetrySignal[] = [];
  const compatibility: { error: ModelError | null } = { error: null };
  const incompatibleRouteIds = new Set<string>();
  const relaxedRouteIds = new Set<string>();
  const deferredIncompatible: {
    candidate: DispatchCandidate;
    latencyMs: number;
    error: ModelError;
  }[] = [];
  let upstreamAttempts = 0;
  const retryLater = (
    candidate: DispatchCandidate,
    retry: AttemptRetrySignal,
    attemptStartedAtMs: number,
    upstreamStatus = retry.status,
  ) => {
    recordAttempt(ctx, candidate, {
      status: upstreamStatus,
      latencyMs: performance.now() - attemptStartedAtMs,
      retryKind: retry.reason,
      errorCode: retry.code,
    });
    applyRetryHealthEffects(deps, candidate, retry);
    refusals.push(retry);
  };
  const flushDeferredIncompatible = () => {
    if (deferredIncompatible.length === 0) return;
    for (const item of deferredIncompatible.splice(0)) {
      recordAttempt(ctx, item.candidate, {
        status: item.error.status,
        latencyMs: item.latencyMs,
        retryKind: "incompatible",
        errorCode: item.error.code,
      });
      deps.metrics.recordFailover("incompatible");
    }
  };

  const tryPass = async (
    list: readonly DispatchCandidate[],
    relaxSameProtocolProfileValidation: boolean,
  ): Promise<Response | undefined> => {
    for (let i = 0; i < list.length; i++) {
      if (accounting.isFinalized) break;
      const candidate = list[i]!;
      if (incompatibleRouteIds.has(candidate.route.id)) continue;
      if (reachedAttemptLimit(candidate, upstreamAttempts)) continue;
      const interrupted = await endInterruptedRequest({ ctx, accounting, candidate });
      if (interrupted) return interrupted;

      if (!(await budget.reserve(candidate))) continue;

      const attemptStartedAtMs = performance.now();
      const timeouts = resolveRouteTimeouts(candidate.route, deps.config);
      const attempt = openAttempt(ctx, timeouts.firstContentTimeoutMs);
      let handedOffResponse = false;
      let upstreamResponded = false;

      try {
        const outboundBody = stripRoutingExtensions(
          decoded.clientBody,
          decoded.operation,
          candidate.model.publicId,
          decoded.routing.enableThinking,
        );
        const meteredValidation = authorizePricedOptions(
          ctx,
          candidate,
          accounting.getCustomerSnapshot(candidate),
        );
        const signer = getCachedKeySigner(candidate.channelKey, deps.vertexTokens);
        let prepared: PreparedUpstreamRequest;
        try {
          prepared = await prepareUpstreamRequest({
            binding: candidate.route.binding,
            signer,
            operation: decoded.operation,
            clientBody: outboundBody,
            ...(outboundBody !== decoded.clientBody ? { canMutateClientBody: true } : {}),
            clientHeaders: decoded.clientHeaders,
            ...(ctx.admitted.effectiveOutputBound !== "ceiling" &&
            ctx.admitted.effectiveOutputBound > 0
              ? { outputBound: ctx.admitted.effectiveOutputBound }
              : {}),
            ...(decoded.multipartEntries ? { multipartEntries: decoded.multipartEntries } : {}),
            isStream: decoded.isStream,
            includeTokenCount: false,
            estimateInputTokens: false,
            alreadyValidated: true,
            meteredValidation: { ...meteredValidation, candidates: decoded.candidates },
            ...(relaxSameProtocolProfileValidation
              ? { relaxSameProtocolProfileValidation: true }
              : {}),
            ...(decoded.operation === "videos" ? { unboundProviderRelease: true } : {}),
            signal: attempt.signal,
          });
        } catch (error) {
          if (attempt.signal.aborted || !isRouteCompatibilityError(error)) throw error;
          const latencyMs = performance.now() - attemptStartedAtMs;
          incompatibleRouteIds.add(candidate.route.id);
          if (relaxSameProtocolProfileValidation) compatibility.error = error;
          else compatibility.error ??= error;
          const canRelax =
            !relaxSameProtocolProfileValidation && isRelaxableStaticProfileError(error);
          if (canRelax) {
            relaxedRouteIds.add(candidate.route.id);
            deferredIncompatible.push({ candidate, latencyMs, error });
            continue;
          }
          recordAttempt(ctx, candidate, {
            status: error.status,
            latencyMs,
            retryKind: "incompatible",
            errorCode: error.code,
          });
          deps.metrics.recordFailover("incompatible");
          continue;
        }

        if (!relaxSameProtocolProfileValidation) flushDeferredIncompatible();
        noteDroppedFields(ctx, prepared.droppedFields);
        onAttempt?.(candidate);
        upstreamAttempts++;
        const fetchInit = {
          method: "POST",
          headers: prepared.headers,
          body: prepared.body as BodyInit,
          signal: attempt.signal,
          dispatchDeadline: performance.now() + timeouts.connectTimeoutMs,
          ...(prepared.headersValidated ? { headersValidated: true } : {}),
        };
        if (ctx.clientSignal.aborted) throw ctx.clientSignal.reason;
        attempt.outliveClient(decoded.isStream);
        const fastResult = await sendUpstreamFast(deps, prepared.url, fetchInit);
        upstreamResponded = true;

        const {
          status: upstreamStatus,
          headers: upstreamHeaders,
          contentType: upstreamContentType,
        } = readUpstreamHead(fastResult);

        if (upstreamStatus < 200 || upstreamStatus >= 300) {
          if (upstreamStatus < 400) {
            if (!fastResult.fast) await fastResult.response.body?.cancel().catch(() => undefined);
            return await endRequest(
              { ctx, accounting, candidate },
              {
                status: 502,
                code: "upstream_redirect",
                message: `Upstream returned HTTP ${upstreamStatus}`,
              },
              { attemptStartedAtMs },
            );
          }
          let errorBytes: Uint8Array;
          try {
            errorBytes = await readUpstreamError(
              fastResult,
              deps.config.maxBodyBytes,
              attempt.signal,
            );
          } catch (error) {
            if (ctx.clientSignal.aborted || ctx.drainSignal.aborted) throw error;
            const statusRefusal = classifyUpstreamRefusal({
              status: upstreamStatus,
              headers: upstreamHeaders,
              body: new Uint8Array(0),
              rules: prepared.mergedOverrides.error_rules,
            });
            retryLater(
              candidate,
              statusRefusal ?? networkFailure(error),
              attemptStartedAtMs,
              upstreamStatus,
            );
            continue;
          }
          const refusal = classifyUpstreamRefusal({
            status: upstreamStatus,
            headers: upstreamHeaders,
            body: errorBytes,
            rules: prepared.mergedOverrides.error_rules,
          });
          if (refusal) {
            retryLater(candidate, refusal, attemptStartedAtMs, upstreamStatus);
            continue;
          }

          const message = `Upstream returned HTTP ${upstreamStatus}`;
          const response = relayUpstreamError({
            operation: decoded.operation,
            requestId: ctx.requestId,
            channelName: candidate.route.channel.name,
            status: upstreamStatus,
            contentType: upstreamContentType,
            bytes: errorBytes,
          });
          return await endRequest(
            { ctx, accounting, candidate },
            { status: upstreamStatus, code: `upstream_client_${upstreamStatus}`, message },
            { attemptStartedAtMs, response },
          );
        }

        let result: AttemptResult;
        if (answersWithStream(decoded, upstreamContentType)) {
          attempt.release();
          result = await handleStreamResponse({
            deps,
            ctx,
            accounting,
            candidate,
            primaryCandidate,
            prepared,
            fastResult,
            upstreamStatus,
            attemptStartedAtMs,
            abortUpstream: attempt.abort,
          });
        } else {
          attempt.detachClient();
          result = await handleUnaryResponse({
            deps,
            ctx,
            accounting,
            candidate,
            primaryCandidate,
            prepared,
            fastResult,
            upstreamStatus,
            upstreamContentType,
            upstreamHeaders,
            attemptStartedAtMs,
            attemptSignal: attempt.signal,
          });
        }
        if (result.kind === "response") {
          handedOffResponse = true;
          return result.response;
        }
        if (accounting.isFinalized) {
          throw new GatewayError(result.status, result.code, result.message);
        }
        const interruptedAttempt = await endInterruptedRequest(
          { ctx, accounting, candidate },
          attemptStartedAtMs,
        );
        if (interruptedAttempt) return interruptedAttempt;
        retryLater(candidate, result, attemptStartedAtMs);
      } catch (error) {
        if (accounting.isFinalized) throw error;
        const interruptedAttempt = await endInterruptedRequest(
          { ctx, accounting, candidate },
          attemptStartedAtMs,
        );
        if (interruptedAttempt) return interruptedAttempt;
        if (isTerminalClientError(error) || upstreamResponded) {
          const failure = describeError(error);
          recordAttempt(ctx, candidate, {
            status: failure.status,
            latencyMs: performance.now() - attemptStartedAtMs,
            errorCode: failure.code,
          });
          await accounting.releaseOnFailure({
            candidate,
            latencyMs: performance.now() - decoded.startedAtMs,
            errorCode: failure.code,
          });
          throw error;
        }
        retryLater(
          candidate,
          networkFailure(attempt.signal.aborted ? attempt.signal.reason : error),
          attemptStartedAtMs,
        );
      } finally {
        attempt.release();
        if (!handedOffResponse) {
          accounting.releaseSubsidyReservation();
        }
      }
    }
    return undefined;
  };

  const pass1Response = await tryPass(candidates, false);
  if (pass1Response) return pass1Response;

  if (!accounting.isFinalized && relaxedRouteIds.size > 0) {
    for (const routeId of relaxedRouteIds) incompatibleRouteIds.delete(routeId);
    const relaxedCandidates = candidates.filter((candidate) =>
      relaxedRouteIds.has(candidate.route.id),
    );
    deferredIncompatible.length = 0;
    const pass2Response = await tryPass(relaxedCandidates, true);
    if (pass2Response) return pass2Response;
  }
  flushDeferredIncompatible();

  if (budget.rejection) {
    await accounting.releaseOnFailure({
      candidate: candidates[0],
      latencyMs: performance.now() - decoded.startedAtMs,
      errorCode: budget.rejection.code,
    });
    throw budget.rejection;
  }

  const lastError = refusals.at(-1);
  if (compatibility.error && !lastError) {
    await accounting.releaseOnFailure({
      candidate: candidates[0],
      latencyMs: performance.now() - decoded.startedAtMs,
      errorCode: compatibility.error.code,
    });
    throw compatibility.error;
  }

  await accounting.releaseOnFailure({
    candidate: candidates[0],
    latencyMs: performance.now() - decoded.startedAtMs,
    errorCode: lastError?.code ?? "no_healthy_channel",
  });
  throw exhaustedError(lastError);
}
