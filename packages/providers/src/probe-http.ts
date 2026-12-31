import { joinBase, type AuthSchemeConfig } from "@gateway/ai";
import { optionalObject } from "@gateway/ai/values";
import { GatewayError, readBounded, UpstreamPreDispatchError } from "@gateway/contracts";
import { applyAuthToRequest, safeFetch, VertexTokens } from "@gateway/runtime";
import type { ChannelProviderConfig } from "./resolve.ts";

export type ChannelProbeInput = {
  readonly providerPreset: string;
  readonly baseUrl?: string | undefined;
  readonly routingPolicy?: ChannelProviderConfig["routing_policy"] & Record<string, unknown>;
  readonly secret: string;
  readonly vertexTokens?: VertexTokens | undefined;
  readonly allowPrivateUpstream?: boolean | undefined;
  readonly privateUpstreamCidrs?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
};

export type ProbeRequest = {
  readonly url: URL;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly auth: AuthSchemeConfig;
};

export type ProbeAnswer = {
  readonly httpStatus: number | null;
  readonly latencyMs: number;
  readonly payload: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
};

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 1_000;
const MIN_SECRET_LENGTH = 4;
const SECRET_PARAMS = new Set([
  "key",
  "api_key",
  "apikey",
  "access_token",
  "token",
  "secret",
  "sig",
  "signature",
  "x-amz-signature",
  "x-amz-security-token",
]);

const SECRET_JSON_KEYS = new Set([
  "apikey",
  "api_key",
  "secretaccesskey",
  "secret_access_key",
  "sessiontoken",
  "session_token",
  "access_token",
  "accesstoken",
  "private_key",
  "privatekey",
  "secretkey",
  "secret_key",
  "client_secret",
  "clientsecret",
  "refresh_token",
  "refreshtoken",
  "token",
  "password",
]);

const SECRET_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "api-key",
  "x-api-key",
  "x-goog-api-key",
  "x-amz-security-token",
]);

function collectSecretValues(secret: string, headers?: Headers, authHeaderName?: string): string[] {
  const out = [secret];
  const trimmed = secret.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string" && SECRET_JSON_KEYS.has(k.toLowerCase())) {
            out.push(v);
          }
        }
      }
    } catch {}
  }
  if (headers) {
    const extraHeader = authHeaderName?.toLowerCase();
    headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (!SECRET_HEADERS.has(lower) && lower !== extraHeader) return;
      out.push(value);
      const space = value.indexOf(" ");
      if (space > 0 && space + 1 < value.length) {
        out.push(value.slice(space + 1).trim());
      }
    });
  }
  return out;
}

export function redactUpstreamMessage(
  message: string,
  url: URL,
  secret: string,
  extraSecrets?: readonly string[],
): string {
  const secrets = new Set([secret, url.password, ...(extraSecrets ?? [])]);
  for (const [name, value] of url.searchParams)
    if (SECRET_PARAMS.has(name.toLowerCase()) || value === secret) secrets.add(value);
  const spellings = [...secrets]
    .flatMap((value) => [
      value,
      encodeURIComponent(value),
      new URLSearchParams([["k", value]]).toString().slice(2),
    ])
    .filter((value) => value.length >= MIN_SECRET_LENGTH)
    .toSorted((a, b) => b.length - a.length);
  return spellings
    .reduce((text, value) => text.replaceAll(value, "[REDACTED]"), message)
    .replace(/([?&])([^=&\s"'<>#]+)=([^&\s"'<>#]*)/g, (whole, start, name: string) =>
      SECRET_PARAMS.has(name.toLowerCase()) ? `${start}${name}=[REDACTED]` : whole,
    );
}

export function joinProviderUrl(baseUrl: string, relPath: string, originRelative = false): URL {
  try {
    return joinBase(baseUrl, relPath, { originRelative });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid upstream URL";
    throw new UpstreamPreDispatchError("unsafe_upstream", message, error);
  }
}

const KEY_AUTH_SCHEMES = new Set<AuthSchemeConfig["scheme"]>([
  "none",
  "bearer",
  "header",
  "query",
  "azure_key",
]);

export function authenticatesWithKey(auth: AuthSchemeConfig): boolean {
  return KEY_AUTH_SCHEMES.has(auth.scheme);
}

function parsePayload(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function upstreamMessage(payload: unknown, text: string, status: number): string {
  const body = optionalObject(payload);
  const candidates = [optionalObject(body.error).message, body.message, text];
  const message = candidates.find((value) => typeof value === "string" && value.trim() !== "");
  return typeof message === "string" ? message.trim() : `Upstream returned HTTP ${status}`;
}

export async function sendProbe(
  input: ChannelProbeInput,
  request: ProbeRequest,
): Promise<ProbeAnswer> {
  const { url, method, body, auth } = request;
  const signal = AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const startedAt = performance.now();
  const headers = new Headers(request.headers);
  const authHeaderName = auth.scheme === "header" ? auth.header_name : undefined;
  const answer = (
    httpStatus: number | null,
    payload: unknown,
    error: ProbeAnswer["error"],
  ): ProbeAnswer => ({
    httpStatus,
    latencyMs: Math.max(1, Math.ceil(performance.now() - startedAt)),
    payload,
    error: error && {
      code: error.code,
      message: redactUpstreamMessage(
        error.message,
        url,
        input.secret,
        collectSecretValues(input.secret, headers, authHeaderName),
      ).slice(0, MAX_MESSAGE_LENGTH),
    },
  });
  try {
    await applyAuthToRequest({
      auth,
      secret: input.secret,
      method,
      url,
      headers,
      body: new TextEncoder().encode(body),
      vertexTokens: input.vertexTokens ?? new VertexTokens(),
      signal,
    });
    const { fetchImpl = fetch } = input;
    const response = await safeFetch(
      url,
      { method, headers, signal, ...(body === undefined ? {} : { body }) },
      input.allowPrivateUpstream ?? false,
      input.privateUpstreamCidrs ?? [],
      (target, init) => fetchImpl(target, init),
    );
    const text = new TextDecoder().decode(await readBounded(response.body, MAX_BODY_BYTES, signal));
    const payload = parsePayload(text);
    if (response.ok && !optionalObject(payload).error)
      return answer(response.status, payload, null);
    return answer(response.status, payload, {
      code: `upstream_http_${response.status}`,
      message: upstreamMessage(payload, text, response.status),
    });
  } catch (error) {
    if (error instanceof UpstreamPreDispatchError && error.code === "unsafe_upstream") throw error;
    const known = error instanceof UpstreamPreDispatchError || error instanceof GatewayError;
    return answer(null, undefined, {
      code: signal.aborted ? "probe_timeout" : known ? error.code : "probe_network_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
