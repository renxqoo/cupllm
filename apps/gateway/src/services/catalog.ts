import type { ApiServiceMethod } from "@gateway/db";
import type { SQL } from "bun";
import type { RouteRow } from "../snapshot-loader.ts";
import type { CatalogModel, CatalogServiceEndpoint } from "../snapshot-types.ts";

type EndpointRow = {
  model_id: string;
  service_id: string;
  slug: string;
  method: ApiServiceMethod;
  path: string;
  retry_safe: boolean;
};

type ServiceChannelRow = {
  service_id: string;
  channel_id: string;
  priority: number;
  weight: number;
};

type ServiceRows = {
  readonly endpoints: readonly EndpointRow[];
  readonly channels: readonly ServiceChannelRow[];
};

export async function queryServices(db: SQL): Promise<ServiceRows> {
  const [endpoints, channels] = await Promise.all([
    db<EndpointRow[]>`
      SELECT e.model_id, e.service_id, s.slug, e.method, e.path, e.retry_safe
      FROM public.api_service_endpoints e
      JOIN public.api_services s ON s.id = e.service_id
      WHERE s.enabled = true
      ORDER BY s.slug ASC, e.path ASC, e.method ASC
    `,
    db<ServiceChannelRow[]>`
      SELECT service_id, channel_id, priority, weight
      FROM public.api_service_channels
      ORDER BY priority DESC, weight DESC, channel_id ASC
    `,
  ]);
  return { endpoints, channels };
}

export function serviceRoutes({ endpoints, channels }: ServiceRows): RouteRow[] {
  return endpoints.flatMap((endpoint) =>
    channels
      .filter((channel) => channel.service_id === endpoint.service_id)
      .map(({ channel_id, priority, weight }) => ({
        id: `${endpoint.model_id}:${channel_id}`,
        model_id: endpoint.model_id,
        channel_id,
        upstream_model_id: `${endpoint.method} ${endpoint.path}`,
        operations: ["services"],
        request_policy: null,
        retry_policy: null,
        fallback_subsidy_policy: null,
        priority,
        weight,
        enabled: true,
      })),
  );
}

export function isPathParameter(segment: string): boolean {
  return segment.startsWith("{") && segment.endsWith("}");
}

function specificity({ segments }: CatalogServiceEndpoint): string {
  return segments.map((segment) => (isPathParameter(segment) ? "1" : "0")).join("");
}

export function buildServiceIndex(
  rows: readonly EndpointRow[],
  modelsById: ReadonlyMap<string, CatalogModel>,
): ReadonlyMap<string, readonly CatalogServiceEndpoint[]> {
  const index = new Map<string, CatalogServiceEndpoint[]>();
  for (const { slug, model_id, method, path, retry_safe } of rows) {
    const model = modelsById.get(model_id);
    if (!model) continue;
    const endpoints = index.get(slug) ?? [];
    endpoints.push({
      model,
      method,
      segments: path.slice(1).split("/"),
      retrySafe: retry_safe || method === "GET",
    });
    index.set(slug, endpoints);
  }
  for (const endpoints of index.values())
    endpoints.sort((a, b) => specificity(a).localeCompare(specificity(b)));
  return index;
}
