import { parseClientJson } from "@gateway/ai";
import { readGatewayBody, type BodyInput } from "../inference/request-body.ts";
import { GatewayError, publicServicesPath } from "@gateway/contracts";
import { assertModelAllowed, extractRawApiKey, type AuthenticatedApiKey } from "../auth.ts";
import type { DecodedInferenceRequest, GatewayDeps } from "../inference/types.ts";
import type { JsonBody } from "../pricing.ts";
import { parseRoutingExtensions } from "../routing.ts";
import type { GatewaySnapshot } from "../snapshot.ts";
import type { CatalogServiceEndpoint } from "../snapshot-types.ts";
import { isPathParameter } from "./catalog.ts";

export type ServiceTarget = {
  readonly slug: string;
  readonly path: string;
  readonly search: string;
};

export type ServiceCall = {
  readonly endpoint: CatalogServiceEndpoint;
  readonly path: string;
  readonly search: string;
  readonly body: Uint8Array;
};

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function readServiceTarget(requestUrl: string): ServiceTarget {
  const { pathname, search } = new URL(requestUrl);
  const rest = pathname.slice(publicServicesPath.length + 1);
  const slash = rest.indexOf("/");
  return { slug: rest.slice(0, slash), path: rest.slice(slash), search };
}

function isSafeParameter(segment: string): boolean {
  try {
    const value = decodeURIComponent(segment);
    return value !== "" && value !== "." && value !== ".." && !/[/\\\p{Cc}]/u.test(value);
  } catch {
    return false;
  }
}

function matchesPath({ segments }: CatalogServiceEndpoint, parts: readonly string[]): boolean {
  return (
    segments.length === parts.length &&
    segments.every((segment, index) =>
      isPathParameter(segment) ? isSafeParameter(parts[index]!) : segment === parts[index],
    )
  );
}

function findEndpoint(
  snapshot: GatewaySnapshot,
  { slug, path }: ServiceTarget,
  method: string,
): CatalogServiceEndpoint {
  const parts = path.slice(1).split("/");
  const endpoint = snapshot.servicesBySlug
    .get(slug)
    ?.find((candidate) => candidate.method === method && matchesPath(candidate, parts));
  if (endpoint) return endpoint;
  throw new GatewayError(404, "service_endpoint_not_found", `Unknown service endpoint: ${method}`);
}

function withoutGatewayKey(request: Request, search: string): string {
  const params = new URLSearchParams(search);
  const rawKey = extractRawApiKey(request.headers, undefined, request.url);
  if (!rawKey || ![...params.values()].some((value) => value.trim() === rawKey)) return search;
  const kept = [...params].filter(([, value]) => value.trim() !== rawKey);
  return kept.length > 0 ? `?${new URLSearchParams(kept)}` : "";
}

export function parseJsonBody(contentType: string, bytes: Uint8Array): JsonBody | undefined {
  const mime = contentType.split(";", 1)[0]!.trim().toLowerCase();
  if (mime !== "application/json" && !mime.endsWith("+json")) return undefined;
  try {
    const value: unknown = parseClientJson(utf8Decoder.decode(bytes));
    return value !== null && typeof value === "object" ? (value as JsonBody) : undefined;
  } catch {
    return undefined;
  }
}

export async function decodeServiceRequest(
  input: BodyInput & {
    readonly deps: GatewayDeps;
    readonly request: Request;
    readonly apiKey: AuthenticatedApiKey;
    readonly snapshot: GatewaySnapshot;
    readonly requestId: string;
    readonly target: ServiceTarget;
  },
): Promise<DecodedInferenceRequest> {
  const startedAtMs = performance.now();
  const { deps, request, apiKey, snapshot, requestId, target } = input;
  const endpoint = findEndpoint(snapshot, target, request.method);
  const { publicId } = endpoint.model;
  assertModelAllowed(apiKey, publicId);
  const body = await readGatewayBody(input);
  const parsed = parseJsonBody(request.headers.get("content-type") ?? "", body);
  const clientBody = parsed && !Array.isArray(parsed) ? { ...parsed } : {};
  const routing = parseRoutingExtensions(
    publicId,
    {},
    snapshot.modelsByPublicId,
    deps.config.defaultRoutingStrategy,
    snapshot.routingPrefsByOrgId.get(apiKey.organizationId),
  );
  return {
    service: {
      endpoint,
      path: target.path,
      search: withoutGatewayKey(request, target.search),
      body,
    },
    requestId,
    operation: "services",
    isStream: false,
    clientBody,
    clientHeaders: request.headers,
    rawModel: publicId,
    routing: { ...routing, fallbackModels: [] },
    estimatedInputTokens: 0,
    requestedOutputBound: 0,
    candidates: 1,
    requiredOutputTokens: 0,
    reservationMeasurement: { requestBody: clientBody },
    startedAtMs,
  };
}
