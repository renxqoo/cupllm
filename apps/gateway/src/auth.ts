import type { QuotaGuard } from "@gateway/billing";
import { GatewayError } from "@gateway/contracts";
import { inCidrs, verifier } from "@gateway/runtime";
import type { SQL } from "bun";
import {
  createApiKeyCache,
  type ApiKeyCache,
  type ApiKeyCacheOptions,
  type AuthenticatedApiKey,
  type RawApiKeyLookupResult,
} from "./api-key-cache.ts";
import { buildIpAllowlistError } from "./rate-limit-headers.ts";

export {
  createApiKeyCache,
  type ApiKeyCache,
  type ApiKeyCacheOptions,
  type AuthenticatedApiKey,
  type RawApiKeyLookupResult,
};

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function parseBearerToken(authorization: string): string | null {
  const len = authorization.length;
  if (len <= 7) return null;
  if (
    (authorization.charCodeAt(0) | 32) !== 98 ||
    (authorization.charCodeAt(1) | 32) !== 101 ||
    (authorization.charCodeAt(2) | 32) !== 97 ||
    (authorization.charCodeAt(3) | 32) !== 114 ||
    (authorization.charCodeAt(4) | 32) !== 101 ||
    (authorization.charCodeAt(5) | 32) !== 114
  ) {
    return null;
  }
  let i = 6;
  if (!isAsciiWhitespace(authorization.charCodeAt(i))) return null;
  while (i < len && isAsciiWhitespace(authorization.charCodeAt(i))) i++;
  if (i >= len) return null;
  for (let j = i; j < len; j++) {
    if (isAsciiWhitespace(authorization.charCodeAt(j))) return null;
  }
  return authorization.slice(i);
}

export function extractRawApiKey(headers: Headers, url?: URL, requestUrl?: string): string | null {
  const authorization = headers.get("authorization")?.trim();
  if (authorization) {
    const bearer = parseBearerToken(authorization);
    if (bearer) return bearer;
  }
  const anthropicKey = headers.get("x-api-key")?.trim();
  if (anthropicKey) return anthropicKey;
  const googleKey = headers.get("x-goog-api-key")?.trim();
  if (googleKey) return googleKey;
  if (url) {
    const queryKey = url.searchParams.get("key")?.trim();
    if (queryKey) return queryKey;
    return null;
  }
  if (requestUrl && requestUrl.includes("?")) {
    try {
      const queryKey = new URL(requestUrl).searchParams.get("key")?.trim();
      if (queryKey) return queryKey;
    } catch {}
  }
  return null;
}

export async function authenticateRequest(input: {
  headers: Headers;
  url?: URL | undefined;
  requestUrl?: string | undefined;
  keyPepper: string;
  apiKeyCache: ApiKeyCache;
  quotaGuard: QuotaGuard;
  checkRevocationNow?: boolean | undefined;
  onApiKeyAuthenticated?: ((apiKeyId: string, nowMs: number) => void) | undefined;
  nowMs?: (() => number) | undefined;
}): Promise<AuthenticatedApiKey> {
  const rawKey = extractRawApiKey(input.headers, input.url, input.requestUrl);
  if (!rawKey) {
    throw new GatewayError(401, "missing_api_key", "Missing API key");
  }

  let keyHash: string;
  let record: AuthenticatedApiKey | null;
  const rawHit = input.apiKeyCache.getByRawKey?.(rawKey, input.keyPepper);
  if (rawHit) {
    keyHash = rawHit.keyHash;
    if (input.checkRevocationNow) {
      const revoked = await input.quotaGuard.isKeyRevoked(keyHash);
      if (revoked) {
        input.apiKeyCache.invalidate(keyHash);
        throw new GatewayError(401, "invalid_api_key", "API key has been revoked");
      }
    }
    record = rawHit.record;
  } else {
    keyHash = verifier(rawKey, input.keyPepper);
    if (input.checkRevocationNow) {
      const revoked = await input.quotaGuard.isKeyRevoked(keyHash);
      if (revoked) {
        input.apiKeyCache.invalidate(keyHash);
        throw new GatewayError(401, "invalid_api_key", "API key has been revoked");
      }
    }
    record = await input.apiKeyCache.get(keyHash);
    if (record && record.enabled) {
      input.apiKeyCache.rememberRawKey?.(rawKey, input.keyPepper, keyHash, record);
    }
  }

  if (!record || !record.enabled) {
    throw new GatewayError(401, "invalid_api_key", "Invalid or disabled API key");
  }
  const currentMs = input.nowMs ? input.nowMs() : Date.now();
  if (record.expiresAtMs !== null && record.expiresAtMs <= currentMs) {
    throw new GatewayError(401, "api_key_expired", "API key has expired");
  }
  if (record.orgDisabled) {
    throw new GatewayError(403, "organization_disabled", "Organization is disabled");
  }
  if (record.memberUserDisabled === true) {
    throw new GatewayError(403, "account_disabled", "User account is disabled");
  }
  if (record.memberUserId !== null && record.memberSuspended) {
    throw new GatewayError(403, "member_suspended", "Organization member is suspended");
  }
  input.onApiKeyAuthenticated?.(record.id, currentMs);
  return record;
}

export function isRestrictedMemberKey(apiKey: AuthenticatedApiKey): boolean {
  return apiKey.memberUserId !== null && apiKey.memberRole === "MEMBER";
}

export function visibleToKey(db: SQL, apiKey: AuthenticatedApiKey): SQL.Query<unknown> {
  if (!isRestrictedMemberKey(apiKey)) return db`true`;
  return db`api_key_id IN (
    SELECT k.id
    FROM public.api_keys k
    WHERE k.organization_id = ${apiKey.organizationId}::uuid
      AND k.member_user_id = ${apiKey.memberUserId}::uuid
  )`;
}

export function assertModelAllowed(apiKey: AuthenticatedApiKey, publicModelId: string): void {
  if (apiKey.allowedModels !== null && !apiKey.allowedModels.includes(publicModelId)) {
    throw new GatewayError(
      403,
      "model_not_allowed",
      `API key is not permitted to access model ${publicModelId}`,
    );
  }
}

export function assertIpAllowed(apiKey: AuthenticatedApiKey, clientIp: string | undefined): void {
  const orgCidrs = apiKey.orgAllowedIpCidrs ?? [];
  const keyCidrs = apiKey.allowedIpCidrs ?? [];
  if (orgCidrs.length === 0 && keyCidrs.length === 0) return;
  if (orgCidrs.length > 0 && (!clientIp || !inCidrs(clientIp, orgCidrs))) {
    throw buildIpAllowlistError("organization");
  }
  if (keyCidrs.length > 0 && (!clientIp || !inCidrs(clientIp, keyCidrs))) {
    throw buildIpAllowlistError("api_key");
  }
}
