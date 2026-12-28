import { assertSafeRelativePath, hasAsciiControlChar } from "../values/paths.ts";

export { assertSafeRelativePath, hasAsciiControlChar };

const SAFE_PATH_RE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+){0,7}$/;

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

const ANTHROPIC_BETA_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

const SUPPORTED_ANTHROPIC_BETA_FLAGS = new Set([
  "prompt-caching-2024-07-31",
  "extended-cache-ttl-2025-04-11",
  "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14",
  "token-efficient-tools-2025-02-19",
  "output-128k-2025-02-19",
  "claude-code-20250219",
  "effort-2025-11-24",
  "context-1m-2025-08-07",
  "structured-outputs-2025-11-13",
  "pdfs-2024-09-25",
  "token-counting-2024-11-01",
  "code-execution-2025-05-22",
  "computer-use-2025-01-24",
  "web-search-2025-03-05",
  "mcp-client-2025-04-04",
  "mcp-client-2025-11-20",
  "mcp-client-2026-09-15",
  "mcp-client-2026-11-21",
  "context-management-2025-06-27",
  "adaptive-thinking-2026-01-28",
]);

const PROTECTED_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
]);
const CONDITIONAL_HEADER_DENYLIST = new Set([
  ...PROTECTED_HEADER_NAMES,
  "accept",
  "content-type",
  "cookie",
  "set-cookie",
  "expect",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "traceparent",
  "tracestate",
  "upgrade",
  "x-amz-date",
  "x-amz-content-sha256",
  "x-amz-security-token",
]);

export function isProviderRuleHeader(
  name: string,
  auth?: {
    scheme: string;
    header_name?: string | undefined;
    signature_header?: string | undefined;
    timestamp_header?: string | undefined;
    key_id_header?: string | undefined;
  },
): boolean {
  const key = name.toLowerCase();
  if (!/^[a-z0-9_-]{1,64}$/.test(key) || CONDITIONAL_HEADER_DENYLIST.has(key)) return false;
  if (auth?.scheme === "header") return key !== auth.header_name?.toLowerCase();
  if (auth?.scheme === "hmac_sha256") {
    return ![auth.signature_header, auth.timestamp_header, auth.key_id_header].some(
      (header) => header?.toLowerCase() === key,
    );
  }
  return true;
}

export function isForbiddenPathSegment(segment: string): boolean {
  return FORBIDDEN_SEGMENTS.has(segment);
}

export function assertSafeFieldPath(path: string): string[] {
  if (!SAFE_PATH_RE.test(path)) {
    throw new Error(`Invalid field path: ${path}`);
  }
  const parts = path.split(".");
  for (const seg of parts) {
    if (isForbiddenPathSegment(seg)) {
      throw new Error(`Forbidden field path segment: ${seg}`);
    }
  }
  return parts;
}

const HEADER_TCHAR_TABLE = new Uint8Array(128);
for (const ch of "!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz") {
  HEADER_TCHAR_TABLE[ch.charCodeAt(0)] = 1;
}

export function isValidProviderHeaderName(name: string): boolean {
  const len = name.length;
  if (len === 0) return false;
  for (let i = 0; i < len; i++) {
    const c = name.charCodeAt(i);
    if (c >= 128 || HEADER_TCHAR_TABLE[c] !== 1) return false;
  }
  return true;
}

export function isValidProviderHeaderValue(value: string): boolean {
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c > 255 || (c < 32 && c !== 9) || c === 127) return false;
  }
  return true;
}

export function sanitizeProviderHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase().trim();
    if (!lower || PROTECTED_HEADER_NAMES.has(lower)) continue;
    if (hasAsciiControlChar(k) || hasAsciiControlChar(v)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function filterAnthropicBetaHeader(
  rawClientValue: string | null | undefined,
  existingProviderValue?: string | undefined,
): string | undefined {
  const seen = new Set<string>();
  const kept: string[] = [];
  if (existingProviderValue) {
    for (const part of existingProviderValue.split(",")) {
      const token = part.trim();
      if (!token || token.includes("\r") || token.includes("\n")) continue;
      const lower = token.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      kept.push(token);
    }
  }
  if (rawClientValue && !rawClientValue.includes("\r") && !rawClientValue.includes("\n")) {
    for (const part of rawClientValue.split(",")) {
      const token = part.trim();
      if (!token || !ANTHROPIC_BETA_TOKEN_RE.test(token)) continue;
      const lower = token.toLowerCase();
      if (!SUPPORTED_ANTHROPIC_BETA_FLAGS.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      kept.push(lower);
    }
  }
  return kept.length > 0 ? kept.join(",") : undefined;
}
