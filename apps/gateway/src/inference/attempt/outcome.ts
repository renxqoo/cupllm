import type { ModelError, Usage } from "@gateway/ai/values";
import type { RequestNoticeCode } from "@gateway/contracts";
import { protocolErrorResponse, type RequestFailure } from "../../error-response.ts";
import type { DispatchCandidate } from "../../routing.ts";
import type { RequestAccounting } from "../accounting.ts";
import {
  answerFaultReason,
  CLIENT_ABORTED,
  GATEWAY_DRAINING,
  isUpstreamFault,
} from "../failures.ts";
import { recordUpstreamFailure } from "./lifecycle.ts";
import type {
  AttemptRetrySignal,
  GatewayDeps,
  RequestContext,
  SettleSuccessInput,
} from "../types.ts";

export type AttemptScope = {
  readonly ctx: RequestContext;
  readonly accounting: RequestAccounting;
  readonly candidate: DispatchCandidate;
};

type AttemptTiming = {
  readonly latencyMs: number;
  readonly ttftMs?: number | undefined;
};

export function errorResponse(
  { requestId, decoded: { operation } }: RequestContext,
  failure: RequestFailure,
  headers?: Record<string, string>,
): Response {
  return protocolErrorResponse({ operation, requestId, failure, headers });
}

export function recordAttempt(
  ctx: RequestContext,
  candidate: DispatchCandidate,
  details: AttemptTiming & {
    readonly status: number;
    readonly retryKind?: string | undefined;
    readonly errorCode?: string | undefined;
  },
): void {
  ctx.attempts.push({
    channel_id: candidate.route.channelId,
    channel_key_hint: candidate.channelKey.secretHint,
    upstream_model: candidate.route.upstreamModelId,
    status: details.status,
    latency_ms: Math.max(0, Math.trunc(details.latencyMs)),
    ttft_ms: details.ttftMs === undefined ? null : Math.max(0, Math.trunc(details.ttftMs)),
    retry_kind: details.retryKind ?? null,
    error_code: details.errorCode ?? null,
  });
}

export function recordFinalAttempt(
  ctx: RequestContext,
  candidate: DispatchCandidate,
  outcome: AttemptTiming & {
    readonly status?: number | undefined;
    readonly failure?: RequestFailure | undefined;
    readonly chargeId?: string | null | undefined;
    readonly responseId?: string | null | undefined;
  },
): void {
  const { failure, latencyMs, ttftMs, chargeId, responseId } = outcome;
  const status = failure?.status ?? outcome.status ?? 200;
  recordAttempt(ctx, candidate, { status, latencyMs, ttftMs, errorCode: failure?.code });
  logFinalAttempt(ctx, candidate, { status, failure, ttftMs, chargeId, responseId });
}

function logFinalAttempt(
  ctx: RequestContext,
  candidate: DispatchCandidate,
  outcome: {
    readonly status: number;
    readonly failure?: RequestFailure | undefined;
    readonly ttftMs?: number | undefined;
    readonly chargeId?: string | null | undefined;
    readonly responseId?: string | null | undefined;
  },
): void {
  ctx.recordRequestLog({
    chargeId: outcome.chargeId,
    channelId: candidate.route.channelId,
    modelPublicId: candidate.model.publicId,
    httpStatus: outcome.status,
    durationMs: performance.now() - ctx.decoded.startedAtMs,
    ttftMs: outcome.ttftMs,
    errorCode: outcome.failure?.code,
    errorMessage: outcome.failure?.message,
    responseId: outcome.responseId,
  });
}

export async function endRequest(
  { ctx, accounting, candidate }: AttemptScope,
  failure: RequestFailure,
  options: {
    readonly attemptStartedAtMs?: number | undefined;
    readonly response?: Response | undefined;
  } = {},
): Promise<Response> {
  const { attemptStartedAtMs, response } = options;
  if (attemptStartedAtMs !== undefined)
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
  logFinalAttempt(ctx, candidate, { status: failure.status, failure });
  return response ?? errorResponse(ctx, failure);
}

export async function endInterruptedRequest(
  scope: AttemptScope,
  attemptStartedAtMs?: number,
): Promise<Response | undefined> {
  const { clientSignal, drainSignal } = scope.ctx;
  if (clientSignal.aborted) {
    const response = new Response(null, { status: CLIENT_ABORTED.status });
    return endRequest(scope, CLIENT_ABORTED, { attemptStartedAtMs, response });
  }
  if (drainSignal.aborted) return endRequest(scope, GATEWAY_DRAINING, { attemptStartedAtMs });
  return undefined;
}

export function recordAdaptations(
  {
    deps,
    ctx,
    candidate,
  }: Pick<AttemptScope, "ctx" | "candidate"> & { readonly deps: GatewayDeps },
  adaptations: ReadonlySet<RequestNoticeCode> | undefined,
): void {
  if (!adaptations?.size) return;
  deps.metrics.recordOutputAdaptation(candidate.route.channelId);
  for (const code of [...adaptations].sort()) ctx.notices.push({ code });
}

export function recordAnswerHealth(
  deps: GatewayDeps,
  candidate: DispatchCandidate,
  timing: { ttftMs: number; latencyMs: number; outputTokens: number },
  failure: RequestFailure | null | undefined,
  upstream?: Pick<AttemptRetrySignal, "reason" | "retryAfterMs">,
) {
  if (failure) {
    if (upstream || isUpstreamFault(failure))
      recordUpstreamFailure(deps, candidate, {
        reason: answerFaultReason(failure.code),
        ...upstream,
        code: failure.code,
      });
    return;
  }
  deps.router.recordKeySuccess(candidate.channelKey.id);
  deps.router.recordChannelSuccess(
    candidate.route.channelId,
    timing.ttftMs,
    timing.outputTokens,
    timing.latencyMs,
  );
}

export async function settleAnswer(
  input: AttemptScope &
    AttemptTiming & {
      readonly deps: GatewayDeps;
      readonly primaryCandidate?: DispatchCandidate | undefined;
      readonly usage: Usage;
      readonly estimateOutput?: SettleSuccessInput["estimateOutput"];
      readonly deliveredOutput?: SettleSuccessInput["deliveredOutput"];
      readonly usageConflict?: ModelError | undefined;
      readonly adaptations?: ReadonlySet<RequestNoticeCode> | undefined;
      readonly measuredInput?: boolean | undefined;
      readonly responseBody?: SettleSuccessInput["responseBody"];
      readonly chargeId?: string | undefined;
      readonly responseId?: string | null | undefined;
      readonly status?: number | undefined;
      readonly failure?: RequestFailure | undefined;
    },
) {
  const { deps, ctx, accounting, candidate, latencyMs, status, failure, responseId } = input;
  const ttftMs = input.ttftMs ?? latencyMs;
  const settled = await accounting.settleSuccess({
    ...(input.chargeId ? { chargeId: input.chargeId } : {}),
    candidate,
    primaryCandidate: input.primaryCandidate,
    usage: input.usage,
    estimateOutput: input.estimateOutput,
    deliveredOutput: input.deliveredOutput,
    usageConflict: input.usageConflict,
    measuredInput: input.measuredInput,
    responseBody: input.responseBody,
    latencyMs,
    ttftMs,
    responseId,
    ...(failure ? { errorCode: failure.code } : {}),
  });
  const outputTokens = Number(settled.usage.output_tokens ?? 0);
  recordAnswerHealth(deps, candidate, { ttftMs, outputTokens, latencyMs }, failure);
  recordAdaptations(input, input.adaptations);
  deps.metrics.recordTtft(ttftMs);
  const { chargeId } = settled;
  recordFinalAttempt(ctx, candidate, { status, failure, latencyMs, ttftMs, chargeId, responseId });
  return settled;
}
