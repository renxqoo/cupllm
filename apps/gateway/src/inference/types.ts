import type { AttrValue, ModelError, Operation, Usage } from "@gateway/ai/values";
import type {
  EdgeIpGuard,
  HoldLease,
  QuotaGuard,
  RateLimitInfo,
  SettlementBatcher,
} from "@gateway/billing";
import type { RequestNotice, RequestNoticeCode } from "@gateway/contracts";
import type { InferenceLogAttempt } from "@gateway/db";
import type { CompiledSnapshot, ReservationOutputBound } from "@gateway/kernel";
import type { ModerationWebhookClient, PiiGuard } from "@gateway/providers";
import type { createTransport, Lifecycle, VertexTokens } from "@gateway/runtime";
import type { SQL } from "bun";
import type { ApiKeyUsageTracker } from "../api-key-usage-tracker.ts";
import type { ApiKeyCache, AuthenticatedApiKey } from "../auth.ts";
import type { createRequestBodyBudget } from "./request-body.ts";
import type { GatewayConfig } from "../config.ts";
import type { GatewayMetrics } from "../metrics.ts";
import type { RequestLogWriter } from "../request-log-writer.ts";
import type { ServiceCall } from "../services/call.ts";
import type { FilePin } from "../provider-files.ts";
import type { JsonBody, RequestMeasurement } from "../pricing.ts";
import type { DispatchCandidate, GatewayRouter, ParsedRoutingRequest } from "../routing.ts";
import type { CatalogModel, GatewaySnapshot, SnapshotStore } from "../snapshot.ts";
import type { SessionEvidenceStore } from "../session-evidence.ts";
import type { SubsidyBudgetTracker } from "../subsidy.ts";

const UNSAFE_UPSTREAM_MIME_TYPES = new Set(["text/html", "application/xhtml+xml", "image/svg+xml"]);

export function sanitizeUpstreamContentType(
  raw: string | null | undefined,
  emptyFallback: "application/octet-stream" | "application/json" = "application/octet-stream",
  unsafeFallback: "application/octet-stream" | "application/json" = "application/octet-stream",
): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return emptyFallback;
  const mime = trimmed.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!mime || UNSAFE_UPSTREAM_MIME_TYPES.has(mime)) {
    return unsafeFallback;
  }
  return trimmed;
}

function droppedFieldNames(fields: readonly string[]): string {
  return fields.filter((field) => /^[A-Za-z0-9_.*-]+$/.test(field)).join(",");
}

export function droppedFieldsHeader(fields: readonly string[]): Record<string, string> {
  const names = droppedFieldNames(fields);
  return names ? { "x-gateway-dropped-fields": names } : {};
}

export function noteDroppedFields({ notices }: RequestContext, fields: readonly string[]): void {
  const known = notices.findIndex(({ code }) => code === "request_fields_dropped");
  if (known >= 0) notices.splice(known, 1);
  if (fields.length > 0)
    notices.push({ code: "request_fields_dropped", detail: droppedFieldNames(fields) });
}

export type GatewayTransport = ReturnType<typeof createTransport>;

export type GatewayDeps = {
  readonly bodyBudget: ReturnType<typeof createRequestBodyBudget>;
  readonly db: SQL;
  readonly quotaGuard: QuotaGuard;
  readonly edgeIpGuard?: EdgeIpGuard | undefined;
  readonly settlementBatcher: SettlementBatcher;
  readonly trackPendingSettlement?: ((work: Promise<void>) => void) | undefined;
  readonly snapshotStore: SnapshotStore;
  readonly apiKeyCache: ApiKeyCache;
  readonly apiKeyUsageTracker: ApiKeyUsageTracker;
  readonly router: GatewayRouter;
  readonly metrics: GatewayMetrics;
  readonly transport: GatewayTransport;
  readonly vertexTokens: VertexTokens;
  readonly lifecycle: Lifecycle;
  readonly piiGuard: PiiGuard;
  readonly moderationWebhook: ModerationWebhookClient | null;
  readonly requestLogWriter: RequestLogWriter;
  readonly subsidyTracker: SubsidyBudgetTracker;
  readonly sessionEvidence: SessionEvidenceStore;
  readonly config: GatewayConfig;
  readonly nowMs: () => number;
};

export type StoredTurnPlan = {
  readonly id: string;
  readonly previousId: string | null;
  readonly ancestorIds: readonly string[];
  readonly historyLength: number;
  readonly conversationId: string | null;
  readonly store: boolean;
  readonly background: boolean;
};

export type DecodedInferenceRequest = {
  readonly service?: ServiceCall | undefined;
  readonly storedTurn?: StoredTurnPlan | undefined;
  readonly filePin?: FilePin | undefined;
  readonly requestId: string;
  readonly operation: Operation;
  readonly isStream: boolean;
  readonly geminiStreamJsonArray?: boolean | undefined;
  readonly clientBody: Record<string, unknown>;
  readonly clientHeaders: Headers;
  readonly multipartEntries?: readonly [string, string | File][] | undefined;
  readonly rawModel: string;
  readonly routing: ParsedRoutingRequest;
  readonly estimatedInputTokens: number;
  readonly estimatedBodyTokens?: number | undefined;
  readonly requestedOutputBound: ReservationOutputBound;
  readonly candidates: number;
  readonly requiredOutputTokens: number;
  readonly inputCharacters?: string | undefined;
  readonly serviceTier?: string | undefined;
  readonly pricingAttrs?: Record<string, AttrValue> | undefined;
  readonly pricedAttributes?: Record<string, string> | undefined;
  readonly requestMetrics?: Record<string, string> | undefined;
  readonly reservationMeasurement: RequestMeasurement;
  readonly startedAtMs: number;
};

export type SessionInput = {
  readonly enforced: boolean;
  readonly expectedInputTokens: number | null;
  readonly expectedCacheTokens: number;
  readonly cacheEnforced: boolean;
  readonly cacheMarked: boolean;
  digestFor(modelId: string): string;
};

export type AdmittedRequest = {
  readonly lease: HoldLease;
  readonly admittedAtMs: number;
  readonly admittedAtIso: string;
  readonly effectiveOutputBound: ReservationOutputBound;
  readonly heldOutputBound: ReservationOutputBound;
  readonly maxEstAtoms: bigint;
  readonly reservationMeasurement: RequestMeasurement;
  readonly minBalanceAtoms?: bigint | undefined;
  readonly session?: SessionInput | null | undefined;
  readonly customerSnapshotsByModelId: ReadonlyMap<string, CompiledSnapshot | null>;
  readonly customerSnapshotsByCandidate?:
    ReadonlyMap<DispatchCandidate, CompiledSnapshot | null> | undefined;
  readonly admittedModelIds: ReadonlySet<string>;
  readonly rateLimit?: RateLimitInfo | undefined;
  readonly stopRenew: () => void;
};

export type RecordRequestLogInput = {
  readonly chargeId?: string | null | undefined;
  readonly channelId?: string | null | undefined;
  readonly modelPublicId?: string | undefined;
  readonly httpStatus: number;
  readonly durationMs: number;
  readonly ttftMs?: number | null | undefined;
  readonly errorCode?: string | null | undefined;
  readonly errorMessage?: string | null | undefined;
  readonly responseId?: string | null | undefined;
};

export type RequestContext = {
  readonly requestId: string;
  readonly apiKey: AuthenticatedApiKey;
  readonly snapshot: GatewaySnapshot;
  readonly decoded: DecodedInferenceRequest;
  readonly primaryModel: CatalogModel;
  readonly admitted: AdmittedRequest;
  readonly clientSignal: AbortSignal;
  readonly drainSignal: AbortSignal;
  readonly handoffStreamLifecycle: (done: Promise<void>) => void;
  readonly attempts: InferenceLogAttempt[];
  readonly notices: RequestNotice[];
  readonly recordRequestLog: (input: RecordRequestLogInput) => void;
};

export type AttemptRetrySignal = {
  readonly kind: "retry";
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly reason:
    "rate_limit" | "auth_error" | "upstream_5xx" | "network" | "stream_error" | "invalid_answer";
  readonly retryAfterMs?: number | undefined;
};

export type AttemptResult =
  { readonly kind: "response"; readonly response: Response } | AttemptRetrySignal;

export type SettleSuccessInput = {
  readonly adaptations?: ReadonlySet<RequestNoticeCode> | undefined;
  readonly usageConflict?: ModelError | undefined;
  readonly chargeId?: string | undefined;
  readonly candidate: DispatchCandidate;
  readonly primaryCandidate?: DispatchCandidate | undefined;
  readonly usage: Usage;
  readonly measuredInput?: boolean | undefined;
  readonly reservedOutputTokens?: number | undefined;
  readonly estimateOutput?: (() => number) | undefined;
  readonly responseBody?: JsonBody | undefined;
  readonly latencyMs: number;
  readonly ttftMs?: number | null | undefined;
  readonly responseId?: string | null | undefined;
  readonly errorCode?: string | null | undefined;
};

export type FailureReleaseInput = {
  readonly candidate?: DispatchCandidate | undefined;
  readonly latencyMs: number;
  readonly errorCode: string;
  readonly recordErrorCharge?: boolean | undefined;
};
