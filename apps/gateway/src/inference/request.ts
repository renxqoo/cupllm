import {
  estimateRequestTokens,
  explicitThinkingMinOutputTokens,
  extractRequestPricingMetrics,
  inspectMeteredRequestSignals,
  isMultipartOperation,
  parseClientJson,
  requestCharacters,
  resolveOutputReservationBounds,
  validateMeterableRequest,
  transformRequestTexts,
  validateProtocolRequest,
} from "@gateway/ai";
import {
  isConversationalOperation,
  isImageOperation,
  object,
  type Operation,
} from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import { readGatewayBody, type BodyInput } from "./request-body.ts";
import { fastUuidV7 } from "@gateway/db";
import type { ReservationOutputBound } from "@gateway/kernel";
import { assertModelAllowed, type AuthenticatedApiKey } from "../auth.ts";
import type { RequestMeasurement } from "../pricing.ts";
import { planUsesCharacterPricing } from "../pricing-cache.ts";
import {
  ROUTING_EXTENSION_KEYS,
  parseRoutingExtensions,
  requiresZeroRetention,
  resolveModelSuffix,
  type ParsedRoutingRequest,
} from "../routing.ts";
import type { CatalogModel, GatewaySnapshot } from "../snapshot.ts";
import { resolveReferencedFiles, type FilePin } from "../provider-files.ts";
import { prepareStoredTurn } from "../stored-responses.ts";
import type { DecodedInferenceRequest, GatewayDeps } from "./types.ts";

const outputlessOperations = new Set<Operation>(["embeddings", "rerank", "moderations"]);
const MULTIPART_ARRAY_FIELDS = new Set(["image", "image[]", "timestamp_granularities[]", "prompt"]);
const MULTIPART_BINARY_FIELDS = new Set(["image", "image[]", "mask", "file"]);
const FORBIDDEN_FORM_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type DecodeRequestInput = BodyInput & {
  readonly deps: GatewayDeps;
  readonly request: Request;
  readonly operation: Operation;
  readonly apiKey: AuthenticatedApiKey;
  readonly snapshot: GatewaySnapshot;
  readonly requestId?: string | undefined;
  readonly modelFromPath?: string | undefined;
  readonly streamFromPath?: boolean | undefined;
};

async function parseRequestPayload(input: OpenRequestInput): Promise<{
  clientBody: Record<string, unknown>;
  multipartEntries?: [string, string | File][];
}> {
  const { request, operation } = input;
  const bytes = await readGatewayBody(input);
  if (bytes.byteLength === 0)
    throw new GatewayError(400, "invalid_request", "Request body must not be empty");
  const contentType = request.headers.get("content-type") ?? "";
  if (
    isMultipartOperation(operation) &&
    contentType.toLowerCase().includes("multipart/form-data")
  ) {
    let form: FormData;
    try {
      form = await new Request(request.url, {
        method: "POST",
        headers: { "content-type": contentType },
        body: bytes as BodyInit,
      }).formData();
    } catch {
      throw new GatewayError(400, "invalid_request", "Invalid multipart form-data body");
    }
    const entries: [string, string | File][] = [];
    const clientBody: Record<string, unknown> = {};
    const seenKeys = new Set<string>();
    for (const [key, value] of form.entries()) {
      if (FORBIDDEN_FORM_KEYS.has(key)) {
        throw new GatewayError(400, "invalid_request", `Invalid multipart form field: ${key}`);
      }
      if (typeof value !== "string" && !MULTIPART_BINARY_FIELDS.has(key)) {
        throw new GatewayError(400, "invalid_request", `Unexpected file upload for field: ${key}`);
      }
      if (seenKeys.has(key) && !MULTIPART_ARRAY_FIELDS.has(key)) {
        throw new GatewayError(400, "invalid_request", `Duplicate multipart form field: ${key}`);
      }
      seenKeys.add(key);
      entries.push([key, value]);
      if (typeof value === "string") {
        if (Object.hasOwn(clientBody, key)) {
          const existing = clientBody[key];
          clientBody[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
        } else {
          clientBody[key] = value;
        }
      }
    }
    return { clientBody, multipartEntries: entries };
  }
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    throw new GatewayError(400, "invalid_request", "Request body must be valid UTF-8");
  }
  let parsed: unknown;
  try {
    parsed = parseClientJson(text);
  } catch {
    throw new GatewayError(400, "invalid_json", "Request body must be valid JSON");
  }
  try {
    return { clientBody: object(parsed) };
  } catch {
    throw new GatewayError(400, "invalid_request", "Request body must be a JSON object");
  }
}

async function applyRequestContentPolicies(input: {
  deps: GatewayDeps;
  requestId: string;
  apiKey: AuthenticatedApiKey;
  operation: Operation;
  modelName: string;
  body: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<Record<string, unknown>> {
  const { deps, requestId, apiKey, operation, modelName, signal } = input;
  let body = input.body;

  if (deps.config.piiGuardMode !== "off") {
    let blockedRule: string | undefined;
    const piiResult = await transformRequestTexts(body, operation, async (text) => {
      const inspected = deps.piiGuard.inspect(text);
      if (inspected.action === "blocked") {
        blockedRule = inspected.findings[0]?.rule ?? "pii_detected";
        return { blocked: true, text };
      }
      return { blocked: false, text: inspected.text };
    });
    if (piiResult.blocked) {
      throw new GatewayError(
        400,
        "content_blocked",
        `Request blocked by PII guard policy (${blockedRule ?? "pii_detected"})`,
      );
    }
    body = piiResult.body;
  }

  if (deps.moderationWebhook) {
    let blockStatus = 400;
    let blockCode = "content_blocked";
    let blockMessage = "Request blocked by moderation policy";
    const webhook = deps.moderationWebhook;
    const modResult = await transformRequestTexts(body, operation, async (text) => {
      const decision = await webhook.check(
        {
          request_id: requestId,
          stage: "request",
          model: modelName,
          operation,
          organization_id: apiKey.organizationId,
          text,
        },
        signal,
      );
      if (decision.action === "block") {
        blockStatus = decision.http_status;
        blockCode = decision.rule_code;
        blockMessage = decision.message;
        return { blocked: true, text };
      }
      if (decision.action === "redact") {
        return { blocked: false, text: decision.text };
      }
      return { blocked: false, text };
    });
    if (modResult.blocked) {
      throw new GatewayError(blockStatus, blockCode, blockMessage);
    }
    body = modResult.body;
  }

  return body;
}

type OpenRequestInput = BodyInput & {
  readonly deps: GatewayDeps;
  readonly request: Request;
  readonly operation: Operation;
  readonly apiKey: AuthenticatedApiKey;
  readonly snapshot: GatewaySnapshot;
  readonly requestId: string;
  readonly modelFromPath?: string | undefined;
  readonly countsTokens?: boolean;
};

async function openRequest(input: OpenRequestInput) {
  const { deps, request, operation, apiKey, snapshot, requestId, modelFromPath } = input;
  const { clientBody: sentBody, multipartEntries } = await parseRequestPayload(input);
  const orgPrefs = snapshot.routingPrefsByOrgId.get(apiKey.organizationId);
  const { body: rawBody, plan: storedTurn } =
    operation === "responses"
      ? await prepareStoredTurn(deps, apiKey, sentBody, {
          requestId,
          zeroRetention: requiresZeroRetention(sentBody, orgPrefs),
        })
      : { body: sentBody, plan: undefined };
  const rawModel = modelFromPath ?? (typeof rawBody.model === "string" ? rawBody.model.trim() : "");
  if (!rawModel) {
    throw new GatewayError(400, "invalid_request", "Missing required model field");
  }
  const routing = parseRoutingExtensions(
    rawModel,
    rawBody,
    snapshot.modelsByPublicId,
    deps.config.defaultRoutingStrategy,
    orgPrefs,
  );
  const model = snapshot.modelsByPublicId.get(routing.primaryModel);
  if (!model) {
    throw new GatewayError(404, "model_not_found", `Unknown or disabled model: ${rawModel}`);
  }
  assertModelAllowed(apiKey, model.publicId);
  if (model.allowedOperations.length > 0 && !model.allowedOperations.includes(operation)) {
    throw new GatewayError(
      400,
      "operation_not_supported",
      `Model ${model.publicId} does not support operation ${operation}`,
    );
  }
  if (!input.countsTokens) validateProtocolRequest(operation, rawBody);
  const clientBody =
    deps.config.piiGuardMode !== "off" || deps.moderationWebhook !== null
      ? await applyRequestContentPolicies({
          deps,
          requestId,
          apiKey,
          operation,
          modelName: model.publicId,
          body: rawBody,
          signal: request.signal,
        })
      : rawBody;
  return { clientBody, multipartEntries, storedTurn, rawModel, routing, model };
}

function estimateInputTokens(
  operation: Operation,
  body: Record<string, unknown>,
  filePin: FilePin | undefined,
  { contextWindow }: CatalogModel,
): number {
  return (
    estimateRequestTokens(operation, body) + Math.min(filePin?.inputTokens ?? 0, contextWindow)
  );
}

export async function decodeInferenceRequest(
  input: DecodeRequestInput,
): Promise<DecodedInferenceRequest> {
  const startedAtMs = performance.now();
  const { deps, request, operation, apiKey, snapshot, streamFromPath } = input;
  const requestId = input.requestId ?? fastUuidV7();
  const { clientBody, multipartEntries, storedTurn, rawModel, routing, model } = await openRequest({
    ...input,
    requestId,
  });

  let syncedMultipartEntries: [string, string | File][] | undefined;
  if (multipartEntries) {
    const arrayCursors = new Map<string, number>();
    syncedMultipartEntries = multipartEntries
      .filter(([key]) => !ROUTING_EXTENSION_KEYS.has(key))
      .map(([key, value]): [string, string | File] => {
        if (typeof value !== "string") return [key, value];
        const updated = clientBody[key];
        if (typeof updated === "string") return [key, updated];
        if (Array.isArray(updated)) {
          const idx = arrayCursors.get(key) ?? 0;
          arrayCursors.set(key, idx + 1);
          const item = updated[idx];
          return [key, typeof item === "string" ? item : value];
        }
        return [key, value];
      });
  }

  const isStream =
    streamFromPath === true ||
    clientBody.stream === true ||
    clientBody.stream === "true" ||
    (operation === "speech" && clientBody.stream_format === "sse");

  const geminiStreamJsonArray =
    operation === "gemini" && isStream && new URL(request.url).searchParams.get("alt") !== "sse";

  const candidates = validateMeterableRequest(clientBody, operation);
  const filePin = await resolveReferencedFiles(deps, apiKey, clientBody);
  const estimatedBodyTokens = estimateRequestTokens(operation, clientBody);
  const estimatedInputTokens =
    estimatedBodyTokens + Math.min(filePin?.inputTokens ?? 0, model.contextWindow);
  const effectiveModelOutputLimit =
    snapshot.settings.reservationOutputCapTokens !== null
      ? Math.min(model.maxOutputTokens, snapshot.settings.reservationOutputCapTokens)
      : model.maxOutputTokens;
  const requestedOutputBound: ReservationOutputBound =
    isConversationalOperation(operation) || operation === "completions"
      ? resolveOutputReservationBounds(
          clientBody,
          operation,
          effectiveModelOutputLimit,
          0,
          model.maxOutputTokens,
        ).outputBound
      : outputlessOperations.has(operation)
        ? 0
        : "ceiling";
  const requiredOutputTokens = explicitThinkingMinOutputTokens(operation, clientBody);
  const signals = inspectMeteredRequestSignals(clientBody, operation);
  const requestMetrics = {
    ...extractRequestPricingMetrics(operation, clientBody),
    est_input_tokens: String(estimatedInputTokens),
  };
  let needsInputCharacters =
    operation === "speech" ||
    operation === "music" ||
    planUsesCharacterPricing(snapshot.pricingPlan, model.publicId);
  if (!needsInputCharacters && routing.fallbackModels.length > 0) {
    for (let i = 0; i < routing.fallbackModels.length; i++) {
      const resolvedFallback = resolveModelSuffix(
        routing.fallbackModels[i]!,
        snapshot.modelsByPublicId,
      );
      if (planUsesCharacterPricing(snapshot.pricingPlan, resolvedFallback.modelName)) {
        needsInputCharacters = true;
        break;
      }
    }
  }
  const rawChars = needsInputCharacters ? requestCharacters(operation, clientBody) : undefined;
  const inputCharacters = rawChars !== undefined ? String(rawChars) : undefined;
  const reservationMeasurement = buildReservationMeasurement({
    operation,
    clientBody,
    estimatedInputTokens,
    inputCharacters,
    signals,
    requestMetrics,
    candidates,
  });

  return {
    requestId,
    operation,
    isStream,
    ...(geminiStreamJsonArray ? { geminiStreamJsonArray: true } : {}),
    clientBody,
    ...(storedTurn ? { storedTurn } : {}),
    ...(filePin ? { filePin } : {}),
    clientHeaders: request.headers,
    ...(syncedMultipartEntries ? { multipartEntries: syncedMultipartEntries } : {}),
    rawModel,
    routing,
    estimatedInputTokens,
    estimatedBodyTokens,
    requestedOutputBound,
    candidates,
    requiredOutputTokens,
    ...(inputCharacters !== undefined ? { inputCharacters } : {}),
    ...(signals.serviceTier !== undefined ? { serviceTier: signals.serviceTier } : {}),
    ...(signals.attrs !== undefined ? { pricingAttrs: signals.attrs } : {}),
    ...(signals.pricedAttributes ? { pricedAttributes: signals.pricedAttributes } : {}),
    requestMetrics,
    reservationMeasurement,
    startedAtMs,
  };
}

function buildReservationMeasurement(input: {
  readonly operation: Operation;
  readonly clientBody: Record<string, unknown>;
  readonly estimatedInputTokens: number;
  readonly inputCharacters: string | undefined;
  readonly signals: ReturnType<typeof inspectMeteredRequestSignals>;
  readonly requestMetrics: ReturnType<typeof extractRequestPricingMetrics>;
  readonly candidates: number;
}): RequestMeasurement {
  const { operation, clientBody, estimatedInputTokens, inputCharacters, signals, requestMetrics } =
    input;
  const measurement: RequestMeasurement = {
    requestBody: clientBody,
    requestMetrics,
    ...(input.candidates > 1 ? { candidates: input.candidates } : {}),
    ...(signals.attrs !== undefined ? { attrs: signals.attrs } : {}),
  };
  if (
    isConversationalOperation(operation) ||
    operation === "completions" ||
    outputlessOperations.has(operation)
  ) {
    measurement.estimatedInputTokens = Math.max(1, estimatedInputTokens);
  }
  if (inputCharacters !== undefined) {
    measurement.inputCharacters = inputCharacters;
  }
  if (isImageOperation(operation)) {
    const rawN = Number(clientBody.n ?? 1);
    measurement.images = Number.isSafeInteger(rawN) && rawN >= 1 ? rawN : 1;
  }
  if (operation === "videos" && requestMetrics.seconds !== "0") {
    measurement.durationSeconds = { video_seconds: requestMetrics.seconds };
  }
  measurement.authorizedHostedTools = signals.hostedTools;
  if (signals.hostedToolLimits) {
    if (Object.keys(signals.hostedToolLimits.perDimension).length > 0) {
      measurement.maxToolCalls = signals.hostedToolLimits.perDimension;
    }
    if (signals.hostedToolLimits.total !== undefined) {
      measurement.maxTotalToolCalls = signals.hostedToolLimits.total;
    }
  }
  return measurement;
}

export async function decodeCountTokensRequest(
  input: Omit<OpenRequestInput, "countsTokens">,
): Promise<{
  model: CatalogModel;
  routing: ParsedRoutingRequest;
  clientBody: Record<string, unknown>;
  estimatedTokens: number;
  filePin: FilePin | undefined;
}> {
  const { model, routing, clientBody } = await openRequest({ ...input, countsTokens: true });
  const filePin = await resolveReferencedFiles(input.deps, input.apiKey, clientBody);
  return {
    model,
    routing,
    clientBody,
    estimatedTokens: estimateInputTokens(input.operation, clientBody, filePin, model),
    filePin,
  };
}
