import { ModelError, type Operation } from "@gateway/ai/values";
import { GatewayError, type RequestNotice } from "@gateway/contracts";
import { fastUuidV7, reportSystemEvent, type InferenceLogAttempt } from "@gateway/db";
import { assertIpAllowed, authenticateRequest, type AuthenticatedApiKey } from "./auth.ts";
import { protocolErrorResponse } from "./error-response.ts";
import { createRequestAccounting } from "./inference/accounting.ts";
import { admitInferenceRequest } from "./inference/admission.ts";
import { mapRejectReason } from "./inference/admission-budget.ts";
import { resolveRouteTimeouts } from "./inference/attempt/lifecycle.ts";
import {
  candidatesForModel,
  collectCandidateModels,
  filterAdmittedCandidates,
  resolveNominalPrimaryCandidate,
  selectDispatchCandidates,
} from "./inference/candidates.ts";
import { dispatchCountTokens } from "./inference/count-tokens.ts";
import { dispatchInference } from "./inference/dispatch.ts";
import { describeError } from "./inference/failures.ts";
import { decodeCountTokensRequest, decodeInferenceRequest } from "./inference/request.ts";
import type { GatewayDeps, RecordRequestLogInput, RequestContext } from "./inference/types.ts";
import { decorateInferenceResponse, launchBackgroundInference } from "./proxy-artifacts.ts";
import {
  buildEdgeIpBlockError,
  GatewayAccessError,
  resolveGatewayClientIp,
  resolveOrgRpmLimit,
} from "./rate-limit-headers.ts";
import { keepsRequestLog } from "./request-log-writer.ts";
import type { DispatchCandidate } from "./routing.ts";
import { decodeServiceRequest, type ServiceTarget } from "./services/call.ts";
import { dispatchService } from "./services/dispatch.ts";
import { publicResponseId } from "./stored-responses.ts";

function parseRequestTags(headers: Headers, apiKeyTags: readonly string[]): string[] {
  const combined: string[] = [...apiKeyTags];
  const raw = headers.get("x-gateway-tags");
  if (raw) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed) combined.push(trimmed);
    }
  }
  return combined;
}

export type ProxyInferenceInput = {
  readonly onDispatch?: ((maxTimeoutMs?: number) => void) | undefined;
  readonly deps: GatewayDeps;
  readonly request: Request;
  readonly operation: Operation;
  readonly modelFromPath?: string | undefined;
  readonly streamFromPath?: boolean | undefined;
  readonly service?: ServiceTarget | undefined;
  readonly peerIp?: string | undefined;
};

export async function authenticateAndGuardClient(input: {
  deps: GatewayDeps;
  request: Request;
  peerIp?: string | undefined;
  checkRevocationNow?: boolean | undefined;
  onAuthenticatedKey?: ((apiKey: AuthenticatedApiKey) => void) | undefined;
}): Promise<{ apiKey: AuthenticatedApiKey; clientIp: string | undefined }> {
  const { deps, request, peerIp, checkRevocationNow, onAuthenticatedKey } = input;
  const clientIp = resolveGatewayClientIp(request, peerIp, deps.config.trustedProxyCidrs);
  const snapshot = deps.snapshotStore.get();
  if (clientIp && deps.edgeIpGuard) {
    const edgeCheck = await deps.edgeIpGuard.checkBeforeAuth(clientIp, {
      ipRpmLimit: snapshot.settings.gatewayIpRpmLimit ?? 0,
      nowMs: deps.nowMs(),
    });
    if (!edgeCheck.allowed) {
      deps.metrics.recordEdgeIpBlocked(
        edgeCheck.reason === "ip_auth_blocked" ? "auth_fail" : "ip_rpm",
      );
      throw buildEdgeIpBlockError(edgeCheck);
    }
  }
  let apiKey: AuthenticatedApiKey;
  try {
    apiKey = await authenticateRequest({
      headers: request.headers,
      requestUrl: request.url,
      keyPepper: deps.config.keyPepper,
      apiKeyCache: deps.apiKeyCache,
      quotaGuard: deps.quotaGuard,
      checkRevocationNow,
      onApiKeyAuthenticated: (apiKeyId, tsMs) => {
        deps.apiKeyUsageTracker.touch(apiKeyId, tsMs);
      },
      nowMs: deps.nowMs,
    });
  } catch (error) {
    if (error instanceof ModelError && error.status === 401 && clientIp && deps.edgeIpGuard) {
      await deps.edgeIpGuard
        .recordAuthFailure(clientIp, {
          failLimit: snapshot.settings.gatewayIpAuthFailLimit ?? 30,
          blockSec: snapshot.settings.gatewayIpAuthBlockSec ?? 300,
          nowMs: deps.nowMs(),
        })
        .catch(() => undefined);
    }
    throw error;
  }
  onAuthenticatedKey?.(apiKey);
  try {
    assertIpAllowed(apiKey, clientIp);
  } catch (error) {
    if (error instanceof GatewayAccessError && error.code === "ip_not_allowed") {
      const rawScope = error.extra?.scope;
      deps.metrics.recordIpAllowlistBlocked(rawScope === "api_key" ? "api_key" : "org");
    }
    throw error;
  }
  return { apiKey, clientIp };
}

function reportUnhandledError(
  { db }: GatewayDeps,
  subject: string,
  requestId: string,
  error: unknown,
): void {
  reportSystemEvent(db, {
    service: "gateway",
    code: "unhandled_error",
    subject,
    error,
    detail: { request_id: requestId },
  });
}

export function formatErrorResponse(
  operation: Operation,
  error: unknown,
  requestId: string,
): Response {
  const access = error instanceof GatewayAccessError ? error : undefined;
  return protocolErrorResponse({
    operation,
    requestId,
    failure: describeError(error),
    headers: access?.headers,
    extra: access?.extra ? { ...access.extra } : undefined,
  });
}

export async function proxyInferenceRequest(input: ProxyInferenceInput): Promise<Response> {
  const { deps, request, operation, modelFromPath, streamFromPath, service } = input;
  const startedAtMs = performance.now();
  const startedEpochMs = deps.nowMs();
  const releaseLifecycle = deps.lifecycle.enter();
  const drainSignal = deps.lifecycle.drainSignal;
  const bodyLease = deps.bodyBudget.open();
  let owners = 1;
  const releaseOwner = () => {
    if (--owners === 0) releaseLifecycle();
  };
  let streamHandoff = false;
  const handoffStreamLifecycle: RequestContext["handoffStreamLifecycle"] = (
    done,
    owner = "stream",
  ) => {
    const ownsBody = owner === "stream" && !streamHandoff;
    if (ownsBody) streamHandoff = true;
    owners++;
    deps.lifecycle.track(
      done.finally(() => {
        if (ownsBody) bodyLease.release();
        releaseOwner();
      }),
    );
  };
  let requestId: string = fastUuidV7();
  let statusForMetrics = 500;
  let authedKey: AuthenticatedApiKey | null = null;
  let resolvedModelPublicId = modelFromPath ?? "unknown";
  const attempts: InferenceLogAttempt[] = [];
  const notices: RequestNotice[] = [];
  let logEmitted = false;
  let storedResponseId: string | undefined;
  const recordRequestLog = (entry: RecordRequestLogInput) => {
    if (logEmitted) return;
    const error_code = entry.errorCode ?? null;
    const kept = { http_status: entry.httpStatus, error_code, notices };
    if (!keepsRequestLog(deps.requestLogWriter.mode, kept)) return;
    logEmitted = true;
    deps.requestLogWriter.enqueue({
      request_id: requestId,
      started_at: new Date(startedEpochMs).toISOString(),
      charge_id: entry.chargeId ?? null,
      organization_id: authedKey?.organizationId ?? null,
      api_key_id: authedKey?.id ?? null,
      operation,
      model_public_id: entry.modelPublicId ?? resolvedModelPublicId,
      channel_id: entry.channelId ?? null,
      ...kept,
      duration_ms: Math.max(0, Math.trunc(entry.durationMs)),
      ttft_ms:
        entry.ttftMs !== undefined && entry.ttftMs !== null
          ? Math.max(0, Math.trunc(entry.ttftMs))
          : null,
      error_message: entry.errorMessage ?? null,
      response_id:
        (storedResponseId && entry.httpStatus === 200 ? storedResponseId : entry.responseId) ??
        null,
      app_referer: request.headers.get("http-referer") ?? request.headers.get("referer"),
      app_title: request.headers.get("x-title"),
      tags: parseRequestTags(request.headers, authedKey?.tags ?? []),
      attempts,
    });
  };

  const fail = (error: unknown): Response => {
    const response = formatErrorResponse(operation, error, requestId);
    const { code, message } = describeError(error);
    statusForMetrics = response.status;
    if (code === "internal_error") reportUnhandledError(deps, operation, requestId, error);
    recordRequestLog({
      channelId: attempts.at(-1)?.channel_id ?? null,
      httpStatus: response.status,
      durationMs: performance.now() - startedAtMs,
      errorCode: code,
      errorMessage: message,
    });
    return response;
  };

  try {
    const { apiKey } = await authenticateAndGuardClient({
      deps,
      request,
      peerIp: input.peerIp,
      onAuthenticatedKey: (key) => {
        authedKey = key;
      },
    });
    const authenticatedAt = performance.now();
    deps.metrics.recordPhase("authentication", authenticatedAt - startedAtMs);
    const snapshot = deps.snapshotStore.get();
    const bodyInput = { onBodyBytes: bodyLease.track, drainSignal };
    const decoded = service
      ? await decodeServiceRequest({
          ...bodyInput,
          deps,
          request,
          apiKey,
          snapshot,
          requestId,
          target: service,
        })
      : await decodeInferenceRequest({
          ...bodyInput,
          deps,
          request,
          operation,
          apiKey,
          snapshot,
          requestId,
          modelFromPath,
          streamFromPath,
        });
    input.onDispatch?.();
    requestId = decoded.requestId;
    if (decoded.storedTurn) storedResponseId = publicResponseId(decoded.storedTurn.id);
    resolvedModelPublicId = decoded.routing.primaryModel || decoded.rawModel;

    const primaryModel =
      decoded.service?.endpoint.model ??
      snapshot.modelsByPublicId.get(decoded.routing.primaryModel)!;
    resolvedModelPublicId = primaryModel.publicId;
    const candidates = selectDispatchCandidates({
      router: deps.router,
      snapshot,
      apiKey,
      service: decoded.service,
      primaryModel,
      operation,
      isStream: decoded.isStream,
      routing: decoded.routing,
      filePin: decoded.filePin,
      body: decoded.clientBody,
    });

    const candidateModels = collectCandidateModels(candidates);
    let maxRouteTimeoutMs = Math.max(
      deps.config.firstContentTimeoutMs,
      deps.config.streamIdleTimeoutMs,
    );
    for (const candidate of candidates) {
      const timeouts = resolveRouteTimeouts(candidate.route, deps.config);
      maxRouteTimeoutMs = Math.max(
        maxRouteTimeoutMs,
        timeouts.firstContentTimeoutMs,
        timeouts.streamIdleTimeoutMs,
      );
    }
    input.onDispatch?.(maxRouteTimeoutMs);
    const requestedPrimary = resolveNominalPrimaryCandidate({
      router: deps.router,
      snapshot,
      primaryModel,
      operation,
      isStream: decoded.isStream,
      routing: decoded.routing,
      filePin: decoded.filePin,
      candidates,
    });

    const admissionStart = performance.now();
    deps.metrics.recordPhase("decode_route", admissionStart - authenticatedAt);
    const admitted = await admitInferenceRequest({
      deps,
      apiKey,
      snapshot,
      model: primaryModel,
      candidateModels,
      candidates,
      primaryCandidate: requestedPrimary,
      decoded,
    });
    deps.metrics.recordPhase("admission", performance.now() - admissionStart);
    const primaryCandidateRef = admitted.primaryCandidate ?? requestedPrimary;

    const admittedCandidates = filterAdmittedCandidates({
      candidates: admitted.candidates,
      admittedModelIds: admitted.admittedModelIds,
      primaryCandidate: primaryCandidateRef,
      organizationId: apiKey.organizationId,
    });
    if (admittedCandidates.length === 0) {
      admitted.stopRenew();
      await deps.quotaGuard
        .releaseHold(apiKey.organizationId, decoded.requestId)
        .catch(() => undefined);
      throw new GatewayError(402, "insufficient_balance", "Insufficient organization balance");
    }

    const background = decoded.storedTurn?.background ? new AbortController() : undefined;
    const ctx: RequestContext = {
      startedAtMs,
      requestId: decoded.requestId,
      apiKey,
      snapshot,
      decoded,
      primaryModel,
      admitted,
      clientSignal: background?.signal ?? request.signal,
      drainSignal,
      handoffStreamLifecycle,
      attempts,
      notices,
      recordRequestLog,
    };
    const accounting = createRequestAccounting(deps, ctx);

    const release = async (error: unknown): Promise<void> => {
      if (accounting.isFinalized) return;
      await accounting
        .releaseOnFailure({
          candidate: admittedCandidates[0],
          latencyMs: performance.now() - startedAtMs,
          errorCode: error instanceof ModelError ? error.code : "dispatch_error",
        })
        .catch(() => undefined);
    };
    const dispatch = async (): Promise<Response> => {
      try {
        if (decoded.service) {
          const response = await dispatchService({
            deps,
            ctx,
            accounting,
            call: decoded.service,
            candidates: admittedCandidates,
          });
          statusForMetrics = response.status;
          return response;
        }
        const writesFiles =
          operation === "files" ||
          Boolean(decoded.reservationMeasurement.authorizedHostedTools?.size);
        let served: DispatchCandidate | undefined;
        const upstreamResponse = await dispatchInference({
          deps,
          ctx,
          accounting,
          candidates: admittedCandidates,
          primaryCandidate: primaryCandidateRef,
          ...(writesFiles ? { onAttempt: (candidate) => (served = candidate) } : {}),
        });
        statusForMetrics = upstreamResponse.status;
        return await decorateInferenceResponse({
          deps,
          apiKey,
          operation,
          decoded,
          served,
          response: upstreamResponse,
        });
      } catch (error) {
        await release(error);
        throw error;
      }
    };
    if (!background || !decoded.storedTurn) return await dispatch();
    const response = await launchBackgroundInference({
      deps,
      apiKey,
      plan: decoded.storedTurn,
      request: decoded.clientBody,
      model: primaryModel.publicId,
      isStream: decoded.isStream,
      controller: background,
      track: handoffStreamLifecycle,
      dispatch,
      release,
      fail,
    });
    statusForMetrics = 200;
    return response;
  } catch (error) {
    return fail(error);
  } finally {
    if (!streamHandoff) bodyLease.release();
    releaseOwner();
    deps.metrics.recordRequest(operation, statusForMetrics, performance.now() - startedAtMs);
  }
}

export async function proxyCountTokensRequest(input: {
  deps: GatewayDeps;
  request: Request;
  protocol: "messages" | "responses" | "gemini";
  modelFromPath?: string | undefined;
  peerIp?: string | undefined;
}): Promise<Response> {
  const { deps, request, protocol, modelFromPath, peerIp } = input;
  const startedAtMs = performance.now();
  const requestId = crypto.randomUUID();
  let releaseInFlight: (() => void) | undefined;
  const bodyLease = deps.bodyBudget.open();
  let status = 200;
  try {
    releaseInFlight = deps.lifecycle.enter();
    const { apiKey } = await authenticateAndGuardClient({
      deps,
      request,
      peerIp,
      checkRevocationNow: true,
    });
    const snapshot = deps.snapshotStore.get();
    const counted = await deps.quotaGuard.countRequest({
      organizationId: apiKey.organizationId,
      apiKeyId: apiKey.id,
      orgRpmLimit: resolveOrgRpmLimit(apiKey, snapshot),
      rpmLimit: apiKey.rpmLimit,
    });
    if (!counted.allowed) {
      throw mapRejectReason("RATE_LIMIT_RPM", apiKey, deps, counted.rateLimit);
    }
    const decoded = await decodeCountTokensRequest({
      onBodyBytes: bodyLease.track,
      drainSignal: deps.lifecycle.drainSignal,
      deps,
      apiKey,
      snapshot,
      request,
      requestId,
      operation: protocol,
      modelFromPath,
    });
    const candidates = candidatesForModel({
      router: deps.router,
      snapshot,
      model: decoded.model,
      operation: protocol,
      isStream: false,
      routing: decoded.routing,
      filePin: decoded.filePin,
    });
    const response = await dispatchCountTokens({
      deps,
      protocol,
      requestId,
      clientBody: decoded.clientBody,
      clientHeaders: request.headers,
      estimatedTokens: decoded.estimatedTokens,
      candidates,
      signal: request.signal,
    });
    status = response.status;
    return response;
  } catch (error) {
    const response = formatErrorResponse(protocol, error, requestId);
    status = response.status;
    if (describeError(error).code === "internal_error")
      reportUnhandledError(deps, `${protocol}:count_tokens`, requestId, error);
    return response;
  } finally {
    releaseInFlight?.();
    bodyLease.release();
    deps.metrics.recordRequest(`${protocol}:count_tokens`, status, performance.now() - startedAtMs);
  }
}
