import { keepsRequestLog } from "./request-log-writer.ts";
import { ModelError, type Operation } from "@gateway/ai/values";
import { BillingError, QuotaUnavailableError } from "@gateway/billing";
import { type RequestNotice, GatewayError } from "@gateway/contracts";
import {
  reportSystemEvent,
  fastUuidV7,
  isPgUnavailable,
  type InferenceLogAttempt,
} from "@gateway/db";
import { DomainError } from "@gateway/kernel";
import { assertIpAllowed, authenticateRequest, type AuthenticatedApiKey } from "./auth.ts";
import { protocolErrorResponse, type RequestFailure } from "./error-response.ts";
import { createRequestAccounting } from "./inference/accounting.ts";
import { admitInferenceRequest } from "./inference/admission.ts";
import { dispatchCountTokens } from "./inference/count-tokens.ts";
import {
  candidatesForModel,
  conversationIdentity,
  selectDispatchCandidates,
} from "./inference/candidates.ts";
import { dispatchInference } from "./inference/dispatch.ts";
import { decodeCountTokensRequest, decodeInferenceRequest } from "./inference/request.ts";
import type { GatewayDeps, RecordRequestLogInput, RequestContext } from "./inference/types.ts";
import {
  buildEdgeIpBlockError,
  GatewayAccessError,
  resolveGatewayClientIp,
} from "./rate-limit-headers.ts";
import type { DispatchCandidate } from "./routing.ts";
import { attachStoredTurn, publicResponseId } from "./stored-responses.ts";
import { registerResponseFiles, registerUploadedFile } from "./provider-files.ts";
import { startBackgroundResponse } from "./background-responses.ts";
import { decodeServiceRequest, type ServiceTarget } from "./services/call.ts";
import { dispatchService } from "./services/dispatch.ts";
import { resolveActiveFallbackSubsidy } from "./subsidy.ts";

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
  readonly onDispatch?: (() => void) | undefined;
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

function isClientCeilingDomainError(error: unknown): error is DomainError {
  return (
    error instanceof DomainError &&
    (error.code === "billing_ceiling" || error.code === "input_reservation_ceiling")
  );
}

function describeError(error: unknown): RequestFailure {
  if (error instanceof ModelError) return error;
  if (error instanceof QuotaUnavailableError)
    return {
      status: 503,
      code: "quota_unavailable",
      message: "Quota service is temporarily unavailable",
    };
  if (isPgUnavailable(error))
    return {
      status: 503,
      code: "database_unavailable",
      message: "Billing database is temporarily unavailable",
    };
  if (error instanceof BillingError)
    return { status: error.httpStatus, code: error.code, message: error.message };
  if (isClientCeilingDomainError(error))
    return { status: 400, code: error.code, message: error.message };
  return { status: 500, code: "internal_error", message: "Internal gateway error" };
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
  const drainController = new AbortController();
  const slot = deps.lifecycle.enterCallback(() => {
    drainController.abort(new Error("gateway_draining"));
  });
  const bodyLease = deps.bodyBudget.open();
  const releaseSlot = () => {
    bodyLease.release();
    slot.release();
  };
  let streamHandoff = false;
  const handoffStreamLifecycle = (done: Promise<void>) => {
    if (streamHandoff) {
      deps.lifecycle.track(done);
      return;
    }
    streamHandoff = true;
    const tracked = done.finally(() => {
      releaseSlot();
    });
    deps.lifecycle.track(tracked);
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
    const snapshot = deps.snapshotStore.get();
    const bodyInput = { onBodyBytes: bodyLease.track, drainSignal: drainController.signal };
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
      conversation: conversationIdentity({
        snapshot,
        apiKey,
        operation,
        body: decoded.clientBody,
      }),
    });

    const candidateModels =
      candidates.length === 1
        ? [candidates[0]!.model]
        : [...new Map(candidates.map((c) => [c.model.id, c.model])).values()];
    const primaryRoutes = snapshot.routesByModelId.get(primaryModel.id) ?? [];
    const nominalPrimary =
      primaryRoutes.length <= 1
        ? candidates[0]!
        : deps.router.selectNominalPrimaryCandidate({
            model: primaryModel,
            routes: primaryRoutes,
            pricingPlan: snapshot.pricingPlan,
            currencyDecimals: snapshot.currencyDecimals,
            operation,
            isStream: decoded.isStream,
            strategy: decoded.routing.strategy,
            providerPrefs: decoded.routing.providerPrefs,
          });
    const requestedPrimary =
      nominalPrimary &&
      !decoded.filePin &&
      nominalPrimary.route.id !== candidates[0]!.route.id &&
      !deps.router.hasHealthyKey(nominalPrimary.route.channel)
        ? nominalPrimary
        : candidates[0]!;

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
    const primaryCandidateRef = admitted.primaryCandidate ?? requestedPrimary;

    const admittedCandidates = admitted.candidates.filter(
      (c) =>
        admitted.admittedModelIds.has(c.model.id) ||
        (c.route.id !== primaryCandidateRef.route.id &&
          resolveActiveFallbackSubsidy(
            primaryCandidateRef.route,
            c.route,
            apiKey.organizationId,
          ) !== null),
    );
    if (admittedCandidates.length === 0) {
      admitted.stopRenew();
      await deps.quotaGuard
        .releaseHold(apiKey.organizationId, decoded.requestId)
        .catch(() => undefined);
      throw new GatewayError(402, "insufficient_balance", "Insufficient organization balance");
    }

    const background = decoded.storedTurn?.background ? new AbortController() : undefined;
    const ctx: RequestContext = {
      requestId: decoded.requestId,
      apiKey,
      snapshot,
      decoded,
      primaryModel,
      admitted,
      clientSignal: background?.signal ?? request.signal,
      drainSignal: drainController.signal,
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
        const uploads = operation === "files";
        const writesFiles =
          uploads || Boolean(decoded.reservationMeasurement.authorizedHostedTools?.size);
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
        const owner = served && { deps, apiKey, candidate: served, response: upstreamResponse };
        if (owner && uploads)
          return await registerUploadedFile({
            ...owner,
            entries: decoded.multipartEntries ?? [],
          });
        const response = owner ? await registerResponseFiles(owner) : upstreamResponse;
        if (!decoded.storedTurn) return response;
        return await attachStoredTurn({
          deps,
          apiKey,
          plan: decoded.storedTurn,
          requestInput: decoded.clientBody.input,
          response,
        });
      } catch (error) {
        await release(error);
        throw error;
      }
    };
    if (!background || !decoded.storedTurn) return await dispatch();
    try {
      const response = await startBackgroundResponse({
        deps,
        apiKey,
        plan: decoded.storedTurn,
        request: decoded.clientBody,
        model: primaryModel.publicId,
        isStream: decoded.isStream,
        controller: background,
        track: handoffStreamLifecycle,
        dispatch: () => dispatch().catch(fail),
        onStartFailure: async (error) => {
          await release(error);
          fail(error);
        },
      });
      statusForMetrics = 200;
      return response;
    } catch (error) {
      await release(error);
      throw error;
    }
  } catch (error) {
    return fail(error);
  } finally {
    if (!streamHandoff) {
      releaseSlot();
    }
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
  const bodyLease = deps.bodyBudget.open();
  let status = 200;
  try {
    const { apiKey } = await authenticateAndGuardClient({
      deps,
      request,
      peerIp,
      checkRevocationNow: true,
    });
    const snapshot = deps.snapshotStore.get();
    const decoded = await decodeCountTokensRequest({
      onBodyBytes: bodyLease.track,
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
    bodyLease.release();
    deps.metrics.recordRequest(`${protocol}:count_tokens`, status, performance.now() - startedAtMs);
  }
}
