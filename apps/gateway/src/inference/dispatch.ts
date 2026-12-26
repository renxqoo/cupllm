import {
  bindingExtractsHostedTool,
  classifyUpstreamErrorSubcode,
  evaluateErrorRules,
  parseProviderJson,
  prepareUpstreamRequest,
  type PreparedUpstreamRequest,
} from "@gateway/ai";
import { ModelError } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import { pricedRequestOptions, type CompiledSnapshot } from "@gateway/kernel";
import { quoteReservationAtoms } from "../pricing.ts";
import { stripRoutingExtensions, type DispatchCandidate } from "../routing.ts";
import { resolveActiveFallbackSubsidy, type SubsidyReservationToken } from "../subsidy.ts";
import type { RequestAccounting } from "./accounting.ts";
import { getCachedKeySigner } from "./ai.ts";
import { endInterruptedRequest, endRequest, recordAttempt } from "./attempt/outcome.ts";
import { handleStreamResponse } from "./attempt/response/stream.ts";
import { handleUnaryResponse } from "./attempt/response/unary.ts";
import {
  type AttemptResult,
  type AttemptRetrySignal,
  type GatewayDeps,
  type RequestContext,
} from "./types.ts";
import {
  readUpstreamError,
  readUpstreamHead,
  relayUpstreamError,
  type UpstreamHeaders,
} from "./upstream-result.ts";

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

const utf8LenientDecoder = new TextDecoder("utf-8");

function readHeader(headers: UpstreamHeaders, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function parseRetryAfterMs(headers: UpstreamHeaders): number | undefined {
  const raw = readHeader(headers, "retry-after")?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.trunc(seconds * 1000);
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    if (delta > 0) return delta;
  }
  return undefined;
}

function isSseContentType(contentType: string): boolean {
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mime === "text/event-stream" || mime === "application/vnd.amazon.eventstream";
}

function applyRetryHealthEffects(
  deps: GatewayDeps,
  candidate: DispatchCandidate,
  retry: AttemptRetrySignal,
): void {
  deps.metrics.recordFailover(retry.reason);
  if (retry.reason === "rate_limit") {
    deps.router.recordKeyRateLimit(candidate.channelKey.id, retry.retryAfterMs);
    return;
  }
  if (retry.reason === "auth_error") {
    deps.router.recordKeyFailure(candidate.channelKey.id, "auth", retry.code);
    return;
  }
  deps.router.recordKeyFailure(
    candidate.channelKey.id,
    retry.reason === "network" ? "network" : "5xx",
    retry.code,
  );
  deps.router.recordChannelFailure(candidate.route.channelId);
}

function networkFailure(error: unknown): AttemptRetrySignal {
  return {
    kind: "retry",
    status: error instanceof ModelError ? error.status : 502,
    code: error instanceof ModelError ? error.code : "upstream_network_error",
    message: error instanceof Error ? error.message : "Upstream request failed",
    reason: "network",
  };
}

function parseErrorBody(bytes: Uint8Array): unknown {
  try {
    const text = utf8LenientDecoder.decode(bytes);
    return text.trimStart().startsWith("{") ? parseProviderJson(text) : undefined;
  } catch {
    return undefined;
  }
}

function classifyUpstreamRefusal(input: {
  readonly status: number;
  readonly headers: UpstreamHeaders;
  readonly body: Uint8Array;
  readonly rules: Parameters<typeof evaluateErrorRules>[2];
}): AttemptRetrySignal | undefined {
  const { status, headers } = input;
  const body = parseErrorBody(input.body);
  const rule = evaluateErrorRules(status, body, input.rules);
  const subcode = classifyUpstreamErrorSubcode(status, body);
  if (status === 429 || rule?.retry_kind === "rate_limit")
    return {
      kind: "retry",
      status: 429,
      code: "rate_limited",
      message: "Upstream rate limit exceeded",
      reason: "rate_limit",
      retryAfterMs: rule?.retry_after_ms ?? parseRetryAfterMs(headers),
    };
  if (
    [401, 402, 403].includes(status) ||
    subcode === "auth_error" ||
    subcode === "upstream_quota_depleted" ||
    rule?.retry_kind === "auth_error" ||
    rule?.retry_kind === "quota_depleted"
  )
    return {
      kind: "retry",
      status,
      code: subcode ?? `upstream_http_${status}`,
      message: "Upstream key authentication or quota error",
      reason: "auth_error",
    };
  if (status >= 500 || rule?.retry_kind === "retryable")
    return {
      kind: "retry",
      status,
      code: `upstream_http_${status}`,
      message: `Upstream returned HTTP ${status}`,
      reason: "upstream_5xx",
    };
  return undefined;
}

function mapTopUpRejectError(reason: string): GatewayError {
  switch (reason) {
    case "FROZEN_DEBT":
      return new GatewayError(
        402,
        "account_frozen_debt",
        "Organization wallet is frozen due to negative cash balance",
      );
    case "KEY_SPEND_LIMIT_EXCEEDED":
      return new GatewayError(402, "spend_limit_exceeded", "API key spend limit exceeded");
    case "MEMBER_ALLOCATION_EXCEEDED":
    case "MEMBER_UNHYDRATED":
      return new GatewayError(
        402,
        "member_allocation_exceeded",
        "Member allocation exceeded or inactive",
      );
    default:
      return new GatewayError(
        402,
        "insufficient_balance",
        "Insufficient organization balance for unsubsidized fallback",
      );
  }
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

async function prepareFallbackAttempt(input: {
  deps: GatewayDeps;
  ctx: RequestContext;
  accounting: RequestAccounting;
  primaryCandidate: DispatchCandidate;
  candidate: DispatchCandidate;
  currentHoldAtoms: bigint;
}): Promise<{ newHoldAtoms: bigint; subsidyToken: SubsidyReservationToken | null }> {
  const { deps, ctx, accounting, primaryCandidate, candidate, currentHoldAtoms } = input;
  const candSnap = accounting.getCustomerSnapshot(candidate);
  if (!candSnap) return { newHoldAtoms: currentHoldAtoms, subsidyToken: null };
  const candEst = quoteReservationAtoms(
    candSnap,
    ctx.decoded.reservationMeasurement,
    ctx.admitted.effectiveOutputBound,
  );
  if (candEst <= currentHoldAtoms) {
    return { newHoldAtoms: currentHoldAtoms, subsidyToken: null };
  }

  const delta = candEst - currentHoldAtoms;
  const activeSubsidy = resolveActiveFallbackSubsidy(
    primaryCandidate.route,
    candidate.route,
    ctx.apiKey.organizationId,
  );
  let subsidyToken: SubsidyReservationToken | null = null;
  let subsidyCovered = 0n;
  if (activeSubsidy) {
    const primarySnap = accounting.getCustomerSnapshot(primaryCandidate);
    const primaryEst = primarySnap
      ? quoteReservationAtoms(
          primarySnap,
          ctx.decoded.reservationMeasurement,
          ctx.admitted.effectiveOutputBound,
        )
      : ctx.admitted.maxEstAtoms;
    const estDiff = candEst > primaryEst ? candEst - primaryEst : 0n;
    if (estDiff > 0n) {
      subsidyToken = deps.subsidyTracker.tryReserve(
        activeSubsidy.budgetKey,
        estDiff,
        activeSubsidy.policy,
        deps.nowMs(),
      );
      if (subsidyToken) {
        subsidyCovered = subsidyToken.amountAtoms;
      }
    }
  }

  const uncoveredDelta = delta > subsidyCovered ? delta - subsidyCovered : 0n;
  if (uncoveredDelta <= 0n) {
    return { newHoldAtoms: currentHoldAtoms, subsidyToken };
  }

  let topUp;
  try {
    topUp = await deps.quotaGuard.topUpHold(
      ctx.apiKey.organizationId,
      ctx.requestId,
      uncoveredDelta,
      {
        minBalanceAtoms: ctx.admitted.minBalanceAtoms ?? 0n,
        spendLimitAtoms: ctx.apiKey.spendLimitAtoms,
      },
    );
  } catch (error) {
    if (subsidyToken) deps.subsidyTracker.release(subsidyToken);
    throw error;
  }
  if (topUp.status !== "OK") {
    if (subsidyToken) deps.subsidyTracker.release(subsidyToken);
    throw mapTopUpRejectError(topUp.reason);
  }
  return { newHoldAtoms: topUp.newHoldAtoms, subsidyToken };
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
  let currentHoldAtoms = ctx.admitted.lease.holdAtoms;
  const refusals: AttemptRetrySignal[] = [];
  let lastBalanceError: GatewayError | null = null;
  let compatibilityError: ModelError | null = null;
  const incompatibleRouteIds = new Set<string>();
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
    accounting.releaseSubsidyReservation();
    const interrupted = await endInterruptedRequest({ ctx, accounting, candidate });
    if (interrupted) return interrupted;

    if (primaryCandidate) {
      try {
        const preparedFallback = await prepareFallbackAttempt({
          deps,
          ctx,
          accounting,
          primaryCandidate,
          candidate,
          currentHoldAtoms,
        });
        currentHoldAtoms = preparedFallback.newHoldAtoms;
        accounting.setSubsidyReservation(preparedFallback.subsidyToken);
        lastBalanceError = null;
      } catch (error) {
        if (error instanceof GatewayError && error.status === 402) {
          recordAttempt(ctx, candidate, {
            status: error.status,
            latencyMs: 0,
            retryKind: "insufficient_balance",
            errorCode: error.code,
          });
          lastBalanceError = error;
          continue;
        }
        await accounting.releaseOnFailure({
          candidate,
          latencyMs: performance.now() - decoded.startedAtMs,
          errorCode: error instanceof ModelError ? error.code : "insufficient_balance",
        });
        throw error;
      }
    }

    const attemptStartedAtMs = performance.now();
    const attemptController = new AbortController();
    const timeoutMs = deps.config.firstContentTimeoutMs;
    const attemptTimer = setTimeout(() => {
      attemptController.abort(new Error("upstream_attempt_timeout"));
    }, timeoutMs);
    attemptTimer.unref();
    const onClientAbort = () => attemptController.abort(ctx.clientSignal.reason);
    const onDrainAbort = () => attemptController.abort(ctx.drainSignal.reason);
    ctx.clientSignal.addEventListener("abort", onClientAbort, { once: true });
    ctx.drainSignal.addEventListener("abort", onDrainAbort, { once: true });
    if (ctx.drainSignal.aborted) onDrainAbort();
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
          signal: attemptController.signal,
        });
      } catch (error) {
        if (attemptController.signal.aborted || !isRouteCompatibilityError(error)) throw error;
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

      onAttempt?.(candidate);
      const fetchInit = {
        method: "POST",
        headers: prepared.headers,
        body: prepared.body as BodyInit,
        signal: attemptController.signal,
        dispatchDeadline: performance.now() + deps.config.connectTimeoutMs,
        ...(prepared.headersValidated ? { headersValidated: true } : {}),
      };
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
          attemptController.signal,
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
      if (decoded.isStream && isSseContentType(upstreamContentType)) {
        clearTimeout(attemptTimer);
        ctx.clientSignal.removeEventListener("abort", onClientAbort);
        ctx.drainSignal.removeEventListener("abort", onDrainAbort);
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
          abortUpstream: (reason) => attemptController.abort(reason),
        });
      } else {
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
          attemptSignal: attemptController.signal,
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
      retryLater(candidate, networkFailure(error), attemptStartedAtMs);
    } finally {
      clearTimeout(attemptTimer);
      ctx.clientSignal.removeEventListener("abort", onClientAbort);
      ctx.drainSignal.removeEventListener("abort", onDrainAbort);
      if (!handedOffResponse) {
        accounting.releaseSubsidyReservation();
      }
    }
  }

  if (lastBalanceError) {
    await accounting.releaseOnFailure({
      candidate: candidates[0],
      latencyMs: performance.now() - decoded.startedAtMs,
      errorCode: lastBalanceError.code,
    });
    throw lastBalanceError;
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
  throw new GatewayError(
    lastError?.status === 429 ? 429 : 503,
    lastError?.code ?? "no_healthy_channel",
    lastError?.message ?? "No healthy upstream channel or key available",
  );
}
