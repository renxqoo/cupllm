import { formatAtomsToDecimal } from "@gateway/kernel";
import { buildRateLimitResponseHeaders } from "../rate-limit-headers.ts";
import type { DispatchCandidate } from "../routing.ts";
import type { RequestContext } from "./types.ts";

const MIME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+\/[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/;

const UNSAFE_UPSTREAM_MIME_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "application/ecmascript",
]);

function isAsciiHeaderValue(value: string, allowTab = true): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((allowTab && code === 0x09) || (code >= 0x20 && code <= 0x7e)) continue;
    return false;
  }
  return true;
}

function isSingleJsonMime(segment: string): boolean {
  const mime = segment.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    mime === "application/json" ||
    (MIME_TOKEN_RE.test(mime) && mime.endsWith("+json") && !mime.endsWith("/+json"))
  );
}

export function isJsonContentType(contentType: string): boolean {
  const parts = contentType.split(",");
  return parts.length > 0 && parts.every(isSingleJsonMime);
}

export function sanitizeRelayedHeaderValue(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  return isAsciiHeaderValue(trimmed, true) ? trimmed : null;
}

export function sanitizeUpstreamContentType(
  raw: string | null | undefined,
  emptyFallback: "application/octet-stream" | "application/json" = "application/octet-stream",
  unsafeFallback: "application/octet-stream" | "application/json" = "application/octet-stream",
): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return emptyFallback;
  if (trimmed.includes(",")) return unsafeFallback;
  const mime = trimmed.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    !mime ||
    !MIME_TOKEN_RE.test(mime) ||
    UNSAFE_UPSTREAM_MIME_TYPES.has(mime) ||
    mime.endsWith("+xml")
  ) {
    return unsafeFallback;
  }
  return isAsciiHeaderValue(trimmed, true) ? trimmed : mime;
}

export function formatChannelHeaderValue(channelName: string): string {
  const trimmed = channelName.trim();
  if (isAsciiHeaderValue(trimmed, false)) return trimmed;
  let cleaned = "";
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    cleaned += code < 0x20 || code === 0x7f ? " " : trimmed[i]!;
  }
  return encodeURIComponent(cleaned.trim().replace(/ {2,}/g, " ").toWellFormed());
}

function droppedFieldNames(fields: readonly string[]): string {
  return fields.filter((field) => /^[A-Za-z0-9_.*-]+$/.test(field)).join(",");
}

export function noteDroppedFields({ notices }: RequestContext, fields: readonly string[]): void {
  const known = notices.findIndex(({ code }) => code === "request_fields_dropped");
  if (known >= 0) notices.splice(known, 1);
  if (fields.length > 0)
    notices.push({ code: "request_fields_dropped", detail: droppedFieldNames(fields) });
}

export function buildBaseResponseHeaders(input: {
  readonly ctx: RequestContext;
  readonly candidate: DispatchCandidate;
  readonly contentType: string;
  readonly droppedFields?: readonly string[] | undefined;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": input.contentType,
    "x-request-id": input.ctx.requestId,
    "x-gateway-channel": formatChannelHeaderValue(input.candidate.route.channel.name),
  };
  if (input.droppedFields && input.droppedFields.length > 0) {
    const names = droppedFieldNames(input.droppedFields);
    if (names) headers["x-gateway-dropped-fields"] = names;
  }
  const rl = input.ctx.admitted.rateLimit;
  if (rl) {
    Object.assign(headers, buildRateLimitResponseHeaders(rl, false));
  }
  return headers;
}

export function buildCostHeaders(
  ctx: RequestContext,
  customerCostAtoms: bigint,
): Record<string, string> {
  const currency = ctx.apiKey.orgSettlementCurrency;
  return {
    "x-gateway-cost-decimal": formatAtomsToDecimal(customerCostAtoms, {
      currency,
      decimalsMap: ctx.snapshot.currencyDecimals,
    }),
    "x-gateway-cost-currency": currency,
  };
}
