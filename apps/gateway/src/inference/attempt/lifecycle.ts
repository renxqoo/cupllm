import { classifyUpstreamErrorSubcode, evaluateErrorRules, parseProviderJson } from "@gateway/ai";
import { ModelError } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import type { DispatchCandidate } from "../../routing.ts";
import type { AttemptRetrySignal, GatewayDeps, RequestContext } from "../types.ts";
import type { UpstreamHeaders } from "../upstream-result.ts";

export const DISCONNECT_GRACE_MS = 60_000;

export function firstContentTimeout() {
  return new ModelError(504, "first_content_timeout", "Upstream first content timeout");
}

export function openAttempt({ clientSignal, drainSignal }: RequestContext, timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(firstContentTimeout()), timeoutMs);
  timer.unref();
  let graceMs = 0;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const abandon = () => controller.abort(clientSignal.reason);
  const onClientAbort = () => {
    if (graceMs === 0) return abandon();
    graceTimer = setTimeout(abandon, graceMs);
    graceTimer.unref();
  };
  const detachClient = () => {
    clearTimeout(graceTimer);
    clientSignal.removeEventListener("abort", onClientAbort);
  };
  const onDrainAbort = () => controller.abort(drainSignal.reason);
  clientSignal.addEventListener("abort", onClientAbort, { once: true });
  drainSignal.addEventListener("abort", onDrainAbort, { once: true });
  if (clientSignal.aborted) onClientAbort();
  if (drainSignal.aborted) onDrainAbort();
  return {
    signal: controller.signal,
    abort: (reason: unknown) => controller.abort(reason),
    detachClient,
    outliveClient(isStream: boolean) {
      if (isStream) graceMs = DISCONNECT_GRACE_MS;
      else detachClient();
    },
    release() {
      clearTimeout(timer);
      detachClient();
      drainSignal.removeEventListener("abort", onDrainAbort);
    },
  };
}

export function exhaustedError(last: AttemptRetrySignal | undefined): GatewayError {
  return new GatewayError(
    last?.status === 429 ? 429 : 503,
    last?.code ?? "no_healthy_channel",
    last?.message ?? "No healthy upstream channel or key available",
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

export function applyRetryHealthEffects(
  deps: GatewayDeps,
  candidate: DispatchCandidate,
  retry: AttemptRetrySignal,
): void {
  deps.metrics.recordFailover(retry.reason);
  recordUpstreamFailure(deps, candidate, retry);
}

const DEFAULT_MAX_ATTEMPTS = 3;

export function reachedAttemptLimit({ route }: DispatchCandidate, attempts: number): boolean {
  return attempts >= (route.retryPolicy?.max_attempts ?? DEFAULT_MAX_ATTEMPTS);
}

export function recordUpstreamFailure(
  deps: GatewayDeps,
  candidate: DispatchCandidate,
  retry: Pick<AttemptRetrySignal, "reason" | "code" | "retryAfterMs">,
): void {
  if (retry.reason === "invalid_answer") return;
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

export function networkFailure(error: unknown): AttemptRetrySignal {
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

export function classifyUpstreamRefusal(input: {
  readonly status: number;
  readonly headers: UpstreamHeaders;
  readonly body: Uint8Array;
  readonly rules?: Parameters<typeof evaluateErrorRules>[2];
}): AttemptRetrySignal | undefined {
  const { status, headers } = input;
  const body = parseErrorBody(input.body);
  const rule = evaluateErrorRules(status, body, input.rules ?? []);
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
