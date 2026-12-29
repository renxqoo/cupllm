import {
  countImageArtifacts,
  createProviderUnaryBody,
  emptyPlaintextStats,
  hasGeneratedResponseOutput,
  inspectProviderUnaryResponse,
  isProviderFailureResponse,
  isReviewedOperation,
  observeUnaryPlaintext,
  parseProviderJson,
  stringifyExact,
  type PlaintextStats,
  type PreparedUpstreamRequest,
} from "@gateway/ai";
import {
  isImageOperation,
  ModelError,
  object,
  protocols,
  type Operation,
  type Usage,
} from "@gateway/ai/values";
import { readBounded, type FastUpstreamResult } from "@gateway/contracts";
import type { GatewayAsyncTaskRecord } from "../../../async-tasks-store.ts";
import type { RequestFailure } from "../../../error-response.ts";
import type { DispatchCandidate } from "../../../routing.ts";
import type { RequestAccounting } from "../../accounting.ts";
import { answerFaultReason, CLIENT_ABORTED } from "../../failures.ts";
import {
  buildBaseResponseHeaders,
  buildCostHeaders,
  isJsonContentType,
  sanitizeUpstreamContentType,
} from "../../response-headers.ts";
import type { AttemptResult, GatewayDeps, RequestContext } from "../../types.ts";
import { relayUpstreamError } from "../../upstream-result.ts";
import {
  estimateDeliveredOutput,
  measureDeliveredOutput,
  requestedOutputLimit,
} from "../../usage-bounds.ts";
import { endInterruptedRequest, endRequest, errorResponse, settleAnswer } from "../outcome.ts";
import { reviewUnaryAnswer } from "./unary-review.ts";
import {
  finalizeVideoAsyncTask,
  prepareVideoAsyncTask,
  videoDurationFields,
} from "./unary-video.ts";

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const utf8ReplacingDecoder = new TextDecoder("utf-8");

function decodeAnswer(bytes: Uint8Array): { text: string; replaced: boolean } {
  try {
    return { text: utf8FatalDecoder.decode(bytes), replaced: false };
  } catch {
    return { text: utf8ReplacingDecoder.decode(bytes), replaced: true };
  }
}

export type HandleUnaryInput = {
  readonly deps: GatewayDeps;
  readonly ctx: RequestContext;
  readonly accounting: RequestAccounting;
  readonly candidate: DispatchCandidate;
  readonly primaryCandidate?: DispatchCandidate | undefined;
  readonly prepared: PreparedUpstreamRequest;
  readonly fastResult: FastUpstreamResult;
  readonly upstreamStatus: number;
  readonly upstreamContentType: string;
  readonly upstreamHeaders: Headers | Record<string, string>;
  readonly attemptStartedAtMs: number;
  readonly attemptSignal: AbortSignal;
};

const JSON_ONLY_OPERATIONS: ReadonlySet<Operation> = new Set([
  ...protocols,
  "completions",
  "embeddings",
  "rerank",
  "moderations",
  "images",
  "image_edits",
]);

function answersWithJson(operation: Operation, contentType: string): boolean {
  return JSON_ONLY_OPERATIONS.has(operation) || isJsonContentType(contentType);
}

function mapRetryKind(retryKind: string): "rate_limit" | "auth_error" | "upstream_5xx" {
  if (retryKind === "rate_limit") return "rate_limit";
  if (retryKind === "auth_error" || retryKind === "quota_depleted") return "auth_error";
  return "upstream_5xx";
}

function observeUnaryOutputStats(
  { upstreamProtocol, mergedOverrides }: PreparedUpstreamRequest,
  rawJson: Record<string, unknown>,
): PlaintextStats | null {
  if (!upstreamProtocol) return null;
  const stats: PlaintextStats = emptyPlaintextStats();
  observeUnaryPlaintext(stats, upstreamProtocol, rawJson, mergedOverrides.chatReasoningPath);
  return stats;
}

function buildFallbackUsage(
  rawUsage: Usage | undefined,
  estimatedInputTokens: number,
  rawJson: Record<string, unknown>,
  clientBody: Record<string, unknown>,
  prepared: PreparedUpstreamRequest,
  imageCount: number | undefined,
  isVideo: boolean,
  estimateOutput: () => number,
): Usage {
  const videoFields = videoDurationFields(rawUsage, rawJson, clientBody, isVideo);
  const protocol = prepared.upstreamProtocol;
  if (
    rawUsage &&
    (!protocol || (rawUsage.input_tokens !== undefined && rawUsage.output_tokens !== undefined)) &&
    (rawUsage.input_tokens !== undefined ||
      rawUsage.output_tokens !== undefined ||
      rawUsage.video_seconds !== undefined ||
      rawUsage.audio_seconds !== undefined ||
      rawUsage.images !== undefined)
  ) {
    return {
      ...rawUsage,
      ...videoFields,
      ...(imageCount !== undefined && rawUsage.images === undefined
        ? { images: String(imageCount) }
        : {}),
    };
  }
  if (videoFields.video_seconds !== undefined) {
    return {
      ...rawUsage,
      ...videoFields,
    };
  }
  let estimatedOut = "0";
  if (rawUsage?.output_tokens === undefined) {
    const reasoning = rawUsage?.reasoning_tokens ? BigInt(rawUsage.reasoning_tokens) : 0n;
    const est = BigInt(Math.max(0, Math.trunc(estimateOutput())));
    estimatedOut = (reasoning > est ? reasoning : est).toString();
  }
  return {
    ...rawUsage,
    input_tokens: rawUsage?.input_tokens ?? String(Math.max(0, estimatedInputTokens)),
    output_tokens: rawUsage?.output_tokens ?? estimatedOut,
    ...(imageCount !== undefined && rawUsage?.images === undefined
      ? { images: String(imageCount) }
      : {}),
  };
}

function resolveUnaryResponseId(
  taskResponseId: string | null,
  clientJson: Record<string, unknown>,
  rawJson: Record<string, unknown>,
): string | null {
  if (taskResponseId !== null) return taskResponseId;
  if (typeof clientJson.id === "string") return clientJson.id;
  if (typeof rawJson.id === "string") return rawJson.id;
  if (typeof rawJson.response_id === "string") return rawJson.response_id;
  return null;
}

export async function handleUnaryResponse(input: HandleUnaryInput): Promise<AttemptResult> {
  const {
    deps,
    ctx,
    accounting,
    candidate,
    prepared,
    fastResult,
    upstreamStatus,
    upstreamContentType,
    upstreamHeaders,
    attemptStartedAtMs,
    attemptSignal,
  } = input;
  const { decoded } = ctx;

  let respBytes: Uint8Array;
  if (fastResult.fast) {
    if (fastResult.body.byteLength > deps.config.maxBodyBytes) {
      return {
        kind: "retry",
        status: 502,
        code: "invalid_upstream",
        message: "Upstream response exceeds configured size limit",
        reason: "invalid_answer",
      };
    }
    respBytes = fastResult.body;
  } else {
    try {
      respBytes = await readBounded(
        fastResult.response.body,
        deps.config.maxBodyBytes,
        attemptSignal,
      );
    } catch (error) {
      const interrupted = await endInterruptedRequest(input, attemptStartedAtMs);
      if (interrupted) return { kind: "response", response: interrupted };
      if (error instanceof ModelError && error.code === "body_too_large") {
        return {
          kind: "retry",
          status: 502,
          code: "invalid_upstream",
          message: "Upstream response exceeds configured size limit",
          reason: "invalid_answer",
        };
      }
      return {
        kind: "retry",
        status: 502,
        code: "upstream_read_failed",
        message: error instanceof Error ? error.message : "Failed to read upstream response",
        reason: "network",
      };
    }
  }

  const latencyMs = performance.now() - attemptStartedAtMs;
  const successStatus = upstreamStatus;
  const isNullBodyStatus = successStatus === 204 || successStatus === 205;

  if (
    !answersWithJson(decoded.operation, upstreamContentType) ||
    (isNullBodyStatus && respBytes.byteLength === 0)
  ) {
    const responseHeaders = new Headers(
      buildBaseResponseHeaders({
        ctx,
        candidate,
        contentType: sanitizeUpstreamContentType(
          upstreamContentType,
          "application/octet-stream",
          "application/octet-stream",
        ),
        droppedFields: prepared.droppedFields,
      }),
    );
    const usage: Usage = {
      input_tokens: String(decoded.estimatedInputTokens),
      output_tokens: "0",
      ...(decoded.inputCharacters !== undefined ? { characters: decoded.inputCharacters } : {}),
    };
    const settled = await settleAnswer({
      ...input,
      usage,
      latencyMs,
      status: successStatus,
      failure: ctx.clientSignal.aborted ? CLIENT_ABORTED : undefined,
    });
    for (const [key, value] of Object.entries(buildCostHeaders(ctx, settled.customerCostAtoms))) {
      responseHeaders.set(key, value);
    }
    return {
      kind: "response",
      response: new Response(isNullBodyStatus ? null : (respBytes as BodyInit), {
        status: successStatus,
        headers: responseHeaders,
      }),
    };
  }

  let rawJson: Record<string, unknown>;
  const { text: answerText, replaced: replacedBytes } = decodeAnswer(respBytes);
  try {
    rawJson = object(parseProviderJson(answerText));
  } catch {
    return {
      kind: "retry",
      status: 502,
      code: "invalid_upstream_json",
      message: "Upstream returned invalid JSON payload",
      reason: "invalid_answer",
    };
  }

  const source = prepared.upstreamProtocol ?? decoded.operation;
  const answered = hasGeneratedResponseOutput(
    rawJson,
    source,
    prepared.mergedOverrides.chatReasoningPath,
  );
  const inspected = inspectProviderUnaryResponse(prepared, {
    status: upstreamStatus,
    headers: upstreamHeaders,
    body: rawJson,
  });
  if (inspected.error && !answered) {
    if (inspected.error.retry_kind === "client_error") {
      const status = upstreamStatus >= 400 ? upstreamStatus : 400;
      const failure = {
        status,
        code: "upstream_client_error",
        message: "Upstream rejected the request",
      };
      const response = relayUpstreamError({
        operation: decoded.operation,
        requestId: ctx.requestId,
        channelName: candidate.route.channel.name,
        status,
        contentType: upstreamContentType || "application/json",
        bytes: respBytes,
      });
      return {
        kind: "response",
        response: await endRequest(input, failure, { attemptStartedAtMs, response }),
      };
    }
    return {
      kind: "retry",
      status: 502,
      code: inspected.error.retry_kind,
      message: "Upstream reported a retryable logical error",
      reason: mapRetryKind(inspected.error.retry_kind),
      retryAfterMs: inspected.error.retry_after_ms,
    };
  }

  if (!answered && isProviderFailureResponse(rawJson, source)) {
    return {
      kind: "retry",
      status: 502,
      code: "upstream_failure",
      message: "Upstream returned a failure response",
      reason: "upstream_5xx",
    };
  }

  let unary: ReturnType<typeof createProviderUnaryBody>;
  let rawUsage: Usage | undefined;
  let clientJson: Record<string, unknown>;
  let responseModified: boolean;
  let binaryResponse: ReturnType<
    ReturnType<typeof createProviderUnaryBody>["render"]
  >["binaryResponse"];
  try {
    unary = createProviderUnaryBody(prepared, rawJson, decoded.clientBody);
    rawUsage = unary.readUsage(decoded.operation);
    const rendered = unary.render(decoded.operation, candidate.model.publicId, rawUsage);
    clientJson = rendered.body;
    responseModified = rendered.modified || replacedBytes;
    binaryResponse = rendered.binaryResponse;
  } catch (error) {
    if (error instanceof ModelError) {
      if (error.status >= 400 && error.status < 500) {
        await accounting.releaseOnFailure({
          candidate,
          latencyMs,
          errorCode: error.code,
        });
        throw error;
      }
      return {
        kind: "retry",
        status: error.status,
        code: error.code,
        message: error.message,
        reason: answerFaultReason(error.code),
      };
    }
    throw error;
  }

  const imageCount = isImageOperation(decoded.operation)
    ? countImageArtifacts(clientJson.data)
    : undefined;
  let unaryStats: PlaintextStats | null | undefined;
  const readUnaryStats = () =>
    unaryStats === undefined
      ? (unaryStats = observeUnaryOutputStats(prepared, unary.adaptedBody))
      : unaryStats;
  const estimateOutput = () => {
    const stats = readUnaryStats();
    return stats ? estimateDeliveredOutput(stats, requestedOutputLimit(ctx.admitted, decoded)) : 0;
  };
  const deliveredOutput = () => {
    const stats = readUnaryStats();
    return stats
      ? measureDeliveredOutput(stats, undefined, unary.hasNonTextOutput)
      : {
          estimated: 0,
          upperBound: 0,
          ...(unary.hasNonTextOutput ? { hasNonTextOutput: true } : {}),
        };
  };
  const usage = buildFallbackUsage(
    rawUsage,
    decoded.estimatedInputTokens,
    rawJson,
    decoded.clientBody,
    prepared,
    imageCount,
    decoded.operation === "videos",
    estimateOutput,
  );

  let blocked: RequestFailure | undefined;
  if (
    !binaryResponse &&
    isReviewedOperation(decoded.operation) &&
    (deps.config.piiGuardMode !== "off" || deps.moderationWebhook !== null)
  ) {
    const reviewed = await reviewUnaryAnswer({
      deps,
      ctx,
      candidate,
      operation: decoded.operation,
      clientJson,
      reasoningPath: prepared.mergedOverrides.chatReasoningPath,
      signal: attemptSignal,
    });
    blocked = reviewed.blocked;
    if (!blocked && reviewed.modified) {
      clientJson = reviewed.body;
      responseModified = true;
    }
  }

  let persistedTask: GatewayAsyncTaskRecord | null = null;
  let plannedChargeId: string | undefined;
  let taskResponseId: string | null = null;
  if (decoded.operation === "videos" && !blocked && !binaryResponse) {
    ({ persistedTask, plannedChargeId, taskResponseId } = await prepareVideoAsyncTask({
      deps,
      ctx,
      accounting,
      candidate,
      prepared,
      rawJson,
      latencyMs,
    }));
  }
  const responseId = resolveUnaryResponseId(taskResponseId, clientJson, rawJson);
  const baseHeaders = buildBaseResponseHeaders({
    ctx,
    candidate,
    contentType: binaryResponse
      ? sanitizeUpstreamContentType(
          binaryResponse.contentType,
          "application/octet-stream",
          "application/octet-stream",
        )
      : "application/json",
    droppedFields: prepared.droppedFields,
  });
  const responseHeaders = new Headers(baseHeaders);

  const settled = await settleAnswer({
    ...input,
    chargeId: plannedChargeId,
    usage,
    estimateOutput,
    ...(prepared.upstreamProtocol ? { deliveredOutput } : {}),
    usageConflict: unary.usageConflict,
    adaptations: replacedBytes
      ? new Set([...unary.adaptations, "invalid_utf8" as const])
      : unary.adaptations,
    measuredInput: rawUsage?.input_tokens !== undefined && rawUsage.output_tokens !== undefined,
    responseBody: rawJson,
    latencyMs,
    responseId,
    status: successStatus,
    failure: blocked ?? (ctx.clientSignal.aborted ? CLIENT_ABORTED : undefined),
  });

  if (persistedTask !== null) {
    clientJson = await finalizeVideoAsyncTask(deps, persistedTask, settled.chargeId);
    responseModified = true;
  }

  const costHeaders = buildCostHeaders(ctx, settled.customerCostAtoms);
  for (const [key, value] of Object.entries(costHeaders)) {
    responseHeaders.set(key, value);
  }

  if (blocked) {
    return {
      kind: "response",
      response: errorResponse(ctx, blocked, { ...baseHeaders, ...costHeaders }),
    };
  }

  if (binaryResponse) {
    return {
      kind: "response",
      response: new Response(isNullBodyStatus ? null : (binaryResponse.bytes as BodyInit), {
        status: successStatus,
        headers: responseHeaders,
      }),
    };
  }

  if (respBytes[0] === 0xef && respBytes[1] === 0xbb && respBytes[2] === 0xbf) {
    respBytes = respBytes.subarray(3);
  }
  return {
    kind: "response",
    response: new Response(
      isNullBodyStatus
        ? null
        : responseModified
          ? stringifyExact(clientJson)
          : (respBytes as BodyInit),
      { status: successStatus, headers: responseHeaders },
    ),
  };
}
