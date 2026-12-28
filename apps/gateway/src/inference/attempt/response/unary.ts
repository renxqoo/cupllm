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
import { GatewayError, readBounded, type FastUpstreamResult } from "@gateway/contracts";
import type { GatewayAsyncTaskRecord } from "../../../async-tasks-store.ts";
import type { RequestFailure } from "../../../error-response.ts";
import type { DispatchCandidate } from "../../../routing.ts";
import type { RequestAccounting } from "../../accounting.ts";
import { answerFaultReason, CLIENT_ABORTED } from "../../failures.ts";
import {
  sanitizeUpstreamContentType,
  type AttemptResult,
  type GatewayDeps,
  type RequestContext,
} from "../../types.ts";
import { estimateDeliveredOutput, requestedOutputLimit } from "../../usage-bounds.ts";
import { endInterruptedRequest, endRequest, errorResponse, settleAnswer } from "../outcome.ts";
import { buildSettledResponseHeaders } from "./response-headers.ts";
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

export function isJsonContentType(contentType: string): boolean {
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mime === "application/json" || mime.endsWith("+json");
}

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

function estimateUnaryOutput(
  { upstreamProtocol, mergedOverrides }: PreparedUpstreamRequest,
  rawJson: Record<string, unknown>,
  outputLimit: number | undefined,
): number {
  if (!upstreamProtocol) return 0;
  const stats: PlaintextStats = emptyPlaintextStats();
  observeUnaryPlaintext(stats, upstreamProtocol, rawJson, mergedOverrides.chatReasoningPath);
  return estimateDeliveredOutput(stats, outputLimit);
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
  const estimatedOut =
    rawUsage?.output_tokens === undefined
      ? Math.max(Number(rawUsage?.reasoning_tokens ?? 0), estimateOutput())
      : 0;
  return {
    ...rawUsage,
    input_tokens: rawUsage?.input_tokens ?? String(Math.max(0, estimatedInputTokens)),
    output_tokens: rawUsage?.output_tokens ?? String(estimatedOut),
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
  try {
    if (fastResult.fast) {
      if (fastResult.body.byteLength > deps.config.maxBodyBytes) {
        throw new GatewayError(
          502,
          "invalid_upstream",
          "Upstream response exceeds configured size limit",
        );
      }
      respBytes = fastResult.body;
    } else {
      respBytes = await readBounded(
        fastResult.response.body,
        deps.config.maxBodyBytes,
        attemptSignal,
      );
    }
  } catch (error) {
    const interrupted = await endInterruptedRequest(input, attemptStartedAtMs);
    if (interrupted) return { kind: "response", response: interrupted };
    return {
      kind: "retry",
      status: 502,
      code: "upstream_read_failed",
      message: error instanceof Error ? error.message : "Failed to read upstream response",
      reason: "network",
    };
  }

  const latencyMs = performance.now() - attemptStartedAtMs;
  const successStatus = upstreamStatus >= 200 && upstreamStatus < 300 ? upstreamStatus : 200;
  const isNullBodyStatus = successStatus === 204 || successStatus === 205;

  if (
    !answersWithJson(decoded.operation, upstreamContentType) ||
    (isNullBodyStatus && respBytes.byteLength === 0)
  ) {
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
    const headers = buildSettledResponseHeaders({
      ctx,
      candidate,
      contentType: sanitizeUpstreamContentType(
        upstreamContentType,
        "application/octet-stream",
        "application/octet-stream",
      ),
      customerCostAtoms: settled.customerCostAtoms,
      droppedFields: prepared.droppedFields,
    });
    return {
      kind: "response",
      response: new Response(isNullBodyStatus ? null : (respBytes as BodyInit), {
        status: successStatus,
        headers,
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
      const response = new Response(respBytes as BodyInit, {
        status,
        headers: { "content-type": "application/json", "x-request-id": ctx.requestId },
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
  const estimateOutput = () =>
    estimateUnaryOutput(prepared, rawJson, requestedOutputLimit(ctx.admitted, decoded));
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

  const settled = await settleAnswer({
    ...input,
    chargeId: plannedChargeId,
    usage,
    estimateOutput,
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

  const headers = buildSettledResponseHeaders({
    ctx,
    candidate,
    contentType: binaryResponse
      ? sanitizeUpstreamContentType(
          binaryResponse.contentType,
          "application/octet-stream",
          "application/octet-stream",
        )
      : "application/json",
    customerCostAtoms: settled.customerCostAtoms,
    droppedFields: prepared.droppedFields,
  });

  if (blocked) return { kind: "response", response: errorResponse(ctx, blocked, headers) };

  if (binaryResponse) {
    return {
      kind: "response",
      response: new Response(isNullBodyStatus ? null : (binaryResponse.bytes as BodyInit), {
        status: successStatus,
        headers,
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
      { status: successStatus, headers },
    ),
  };
}
