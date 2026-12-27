import {
  bindingExtractsHostedTool,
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
  classifyUpstreamRefusal,
  exhaustedError,
  networkFailure,
  openAttempt,
} from "./attempt/lifecycle.ts";
import { handleStreamResponse } from "./attempt/response/stream.ts";
import { handleUnaryResponse, isJsonContentType } from "./attempt/response/unary.ts";
import {
  noteDroppedFields,
  type AttemptResult,
  type AttemptRetrySignal,
  type DecodedInferenceRequest,
  type GatewayDeps,
  type RequestContext,
} from "./types.ts";
import { readUpstreamError, readUpstreamHead, relayUpstreamError } from "./upstream-result.ts";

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
  let compatibilityError: ModelError | null = null;
  const incompatibleRouteIds = new Set<string>();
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

  for (let i = 0; i < candidates.length; i++) {
    if (accounting.isFinalized) break;
    const candidate = candidates[i]!;
    if (incompatibleRouteIds.has(candidate.route.id)) continue;
    if (reachedAttemptLimit(candidate, upstreamAttempts)) continue;
    const interrupted = await endInterruptedRequest({ ctx, accounting, candidate });
    if (interrupted) return interrupted;

    if (!(await budget.reserve(candidate))) continue;

    const attemptStartedAtMs = performance.now();
    const attempt = openAttempt(ctx, deps.config.firstContentTimeoutMs);
    let handedOffResponse = false;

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
          ...(decoded.operation === "videos" ? { unboundProviderRelease: true } : {}),
          signal: attempt.signal,
        });
      } catch (error) {
        if (attempt.signal.aborted || !isRouteCompatibilityError(error)) throw error;
        recordAttempt(ctx, candidate, {
          status: error.status,
          latencyMs: performance.now() - attemptStartedAtMs,
          retryKind: "incompatible",
          errorCode: error.code,
        });
        deps.metrics.recordFailover("incompatible");
        incompatibleRouteIds.add(candidate.route.id);
        compatibilityError ??= error;
        continue;
      }

      noteDroppedFields(ctx, prepared.droppedFields);
      onAttempt?.(candidate);
      upstreamAttempts++;
      const fetchInit = {
        method: "POST",
        headers: prepared.headers,
        body: prepared.body as BodyInit,
        signal: attempt.signal,
        dispatchDeadline: performance.now() + deps.config.connectTimeoutMs,
        ...(prepared.headersValidated ? { headersValidated: true } : {}),
      };
      if (ctx.clientSignal.aborted) throw ctx.clientSignal.reason;
      attempt.outliveClient(decoded.isStream);
      const syncDispatch = deps.transport.tryPrepareDispatchSync(
        prepared.url,
        deps.config.allowPrivateUpstream,
        deps.config.privateUpstreamCidrs,
      );
      const fastResult = syncDispatch
        ? await syncDispatch.fetchFast(fetchInit)
        : await deps.transport.fetchFast(
            prepared.url,
            fetchInit,
            deps.config.allowPrivateUpstream,
            deps.config.privateUpstreamCidrs,
          );

      const {
        status: upstreamStatus,
        headers: upstreamHeaders,
        contentType: upstreamContentType,
      } = readUpstreamHead(fastResult);

      if (upstreamStatus >= 400) {
        const errorBytes = await readUpstreamError(
          fastResult,
          deps.config.maxBodyBytes,
          attempt.signal,
        );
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
      if (
        error instanceof ModelError &&
        ((error.status >= 400 && error.status < 500) ||
          error.code.startsWith("moderation_") ||
          error.code.startsWith("policy_"))
      ) {
        recordAttempt(ctx, candidate, {
          status: error.status,
          latencyMs: performance.now() - attemptStartedAtMs,
          errorCode: error.code,
        });
        await accounting.releaseOnFailure({
          candidate,
          latencyMs: performance.now() - decoded.startedAtMs,
          errorCode: error.code,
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

  if (budget.rejection) {
    await accounting.releaseOnFailure({
      candidate: candidates[0],
      latencyMs: performance.now() - decoded.startedAtMs,
      errorCode: budget.rejection.code,
    });
    throw budget.rejection;
  }

  const lastError = refusals.at(-1);
  if (compatibilityError && !lastError) {
    await accounting.releaseOnFailure({
      candidate: candidates[0],
      latencyMs: performance.now() - decoded.startedAtMs,
      errorCode: compatibilityError.code,
    });
    throw compatibilityError;
  }

  await accounting.releaseOnFailure({
    candidate: candidates[0],
    latencyMs: performance.now() - decoded.startedAtMs,
    errorCode: lastError?.code ?? "no_healthy_channel",
  });
  throw exhaustedError(lastError);
}
