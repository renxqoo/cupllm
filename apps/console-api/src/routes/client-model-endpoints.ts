import { normalizeModelCapabilities, type Dimension } from "@gateway/ai/values";
import { currencySchema, GatewayError, type PricingSpecContract } from "@gateway/contracts";
import { loadCurrencyDecimalsMap, type FxRateRow } from "@gateway/db";
import type { Rational } from "@gateway/kernel";
import type { Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import { parseJsonField, roundNullable } from "../http.ts";
import { buildMarketplaceDisplayRates } from "../lib/marketplace-pricing.ts";

type EndpointRouteRow = {
  route_id: string;
  channel_id: string;
  channel_name: string;
  provider_preset: string;
  routing_policy: Record<string, unknown> | string;
  operations: string[] | null;
};

type EndpointLatencyRow = {
  channel_id: string;
  avg_latency_ms: string | null;
  avg_ttft_ms: string | null;
};

type EndpointLatencyCacheEntry = {
  readonly expiresAtMs: number;
  readonly byChannel: ReadonlyMap<
    string,
    { readonly avgLatencyMs: number | null; readonly avgTtftMs: number | null }
  >;
};

const ENDPOINT_LATENCY_CACHE_TTL_MS = 60_000;
const ENDPOINT_LATENCY_CACHE_MAX_ENTRIES = 512;

type RawPriceRow = {
  id: string;
  operation: string;
  currency: string;
  basis: "PROVIDER_USAGE" | "INPUT_CHARACTERS" | "REQUEST_COMPLETION";
  rates: Partial<Record<Dimension, Rational>> | string;
  pricing_spec: PricingSpecContract | string;
};

export function registerClientModelEndpointRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  const endpointLatencyCache = new Map<string, EndpointLatencyCacheEntry>();

  async function loadCachedEndpointLatency(
    publicId: string,
    modelId: string,
  ): Promise<EndpointLatencyCacheEntry["byChannel"]> {
    const nowMs = Date.now();
    const cached = endpointLatencyCache.get(publicId);
    if (cached && cached.expiresAtMs > nowMs) {
      return cached.byChannel;
    }
    if (cached) endpointLatencyCache.delete(publicId);

    const windowStartIso = new Date(nowMs - 24 * 3_600_000).toISOString();
    const latencyRows = await deps.db<EndpointLatencyRow[]>`
      SELECT
        uc.channel_id,
        avg(uc.latency_ms)::text AS avg_latency_ms,
        (avg(uc.ttft_ms) FILTER (WHERE uc.ttft_ms IS NOT NULL))::text AS avg_ttft_ms
      FROM public.usage_charges uc
      WHERE uc.model_id = ${modelId}::uuid
        AND uc.channel_id IS NOT NULL
        AND uc.created_at >= ${windowStartIso}::timestamptz
      GROUP BY uc.channel_id
    `;
    const byChannel = new Map<
      string,
      { readonly avgLatencyMs: number | null; readonly avgTtftMs: number | null }
    >();
    for (const row of latencyRows) {
      byChannel.set(row.channel_id, {
        avgLatencyMs: roundNullable(row.avg_latency_ms),
        avgTtftMs: roundNullable(row.avg_ttft_ms),
      });
    }

    for (const [key, entry] of endpointLatencyCache) {
      if (entry.expiresAtMs <= nowMs) endpointLatencyCache.delete(key);
    }
    while (endpointLatencyCache.size >= ENDPOINT_LATENCY_CACHE_MAX_ENTRIES) {
      const oldestKey = endpointLatencyCache.keys().next().value;
      if (oldestKey === undefined) break;
      endpointLatencyCache.delete(oldestKey);
    }
    endpointLatencyCache.set(publicId, {
      expiresAtMs: nowMs + ENDPOINT_LATENCY_CACHE_TTL_MS,
      byChannel,
    });
    return byChannel;
  }

  app.get("/api/v1/models/:publicId{.+}/endpoints", async (c) => {
    const rawParam = c.req.param("publicId");
    let publicId: string;
    try {
      publicId = decodeURIComponent(rawParam).replace(/^\/+|\/+$/g, "");
    } catch {
      throw new GatewayError(400, "invalid_request", "Malformed model identifier");
    }
    if (!publicId) {
      throw new GatewayError(400, "invalid_request", "Model identifier is required");
    }

    const requestedCurrencyRaw = c.req.query("currency")?.trim().toUpperCase();
    const requestedCurrency =
      requestedCurrencyRaw && currencySchema.safeParse(requestedCurrencyRaw).success
        ? requestedCurrencyRaw
        : null;

    const [model] = await deps.db<
      {
        id: string;
        public_id: string;
        display_name: string;
        provider_family: string;
        capabilities: string[] | null;
        allowed_operations: string[] | null;
        context_window: number;
        max_output_tokens: number;
      }[]
    >`
      SELECT
        id, public_id, display_name, provider_family,
        capabilities, allowed_operations, context_window, max_output_tokens
      FROM public.models
      WHERE public_id = ${publicId} AND enabled = true AND kind = 'model'
    `;
    if (!model) {
      throw new GatewayError(404, "model_not_found", `Model not found: ${publicId}`);
    }

    const [routeRows, latencyByChannel, priceRows, decimalsMap, activeFxRows] = await Promise.all([
      deps.db<EndpointRouteRow[]>`
        SELECT
          mr.id AS route_id,
          ch.id AS channel_id,
          ch.name AS channel_name,
          ch.provider_preset,
          ch.routing_policy,
          mr.operations
        FROM public.model_routes mr
        JOIN public.channels ch ON ch.id = mr.channel_id
        LEFT JOIN public.channel_runtime_overrides cro
          ON cro.channel_id = ch.id
          AND (cro.expires_at IS NULL OR cro.expires_at > now())
        WHERE mr.model_id = ${model.id}::uuid
          AND mr.enabled = true
          AND mr.weight > 0
          AND ch.enabled = true
          AND (cro.channel_id IS NULL OR cro.forced_status = 'NORMAL')
          AND coalesce(cro.weight_override, ch.weight) > 0
        ORDER BY
          coalesce(cro.priority_override, mr.priority) DESC,
          mr.weight DESC,
          mr.id ASC
      `,
      loadCachedEndpointLatency(model.public_id, model.id),
      deps.db<RawPriceRow[]>`
        SELECT id, operation, currency, basis, rates, pricing_spec
        FROM (
          SELECT DISTINCT ON (operation, currency)
            id, operation, currency, basis, rates, pricing_spec, effective_to
          FROM public.price_versions
          WHERE side = 'CUSTOMER'
            AND model_id = ${model.id}::uuid
            AND cancelled_at IS NULL
            AND is_dedicated = false
            AND effective_from <= now()
          ORDER BY operation, currency, effective_from DESC, version DESC, id DESC
        ) latest
        WHERE latest.effective_to IS NULL OR latest.effective_to > now()
      `,
      loadCurrencyDecimalsMap(deps.db),
      deps.db<FxRateRow[]>`
        SELECT
          id, base_currency, quote_currency,
          rate_numerator::text, rate_denominator::text,
          to_char(effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS effective_from,
          to_char(effective_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS effective_to
        FROM public.fx_rate_versions
        WHERE cancelled_at IS NULL
          AND effective_from <= now()
          AND (effective_to IS NULL OR effective_to > now())
        ORDER BY effective_from DESC, id ASC
      `,
    ]);

    const displayCurrency =
      requestedCurrency && Object.hasOwn(decimalsMap, requestedCurrency)
        ? requestedCurrency
        : "USD";

    const parsedCards = priceRows.map((row) => ({
      operation: row.operation,
      currency: row.currency,
      basis: row.basis,
      rates: parseJsonField<Partial<Record<Dimension, Rational>>>(row.rates, {}),
      pricing_spec: parseJsonField<PricingSpecContract>(row.pricing_spec, {}),
    }));
    const publicPricing = buildMarketplaceDisplayRates(
      parsedCards,
      displayCurrency,
      activeFxRows,
      decimalsMap,
    );

    const modelAllowedOps = Array.isArray(model.allowed_operations) ? model.allowed_operations : [];
    const fallbackCaps = normalizeModelCapabilities(model.capabilities);

    const endpoints = routeRows.map((row) => {
      const policy = parseJsonField<Record<string, unknown>>(row.routing_policy, {});
      const zdr = policy.zdr === true;
      const dataCollection =
        policy.data_collection === "allow" || policy.data_collection === "deny"
          ? policy.data_collection
          : zdr
            ? "deny"
            : "allow";
      const region = typeof policy.region === "string" ? policy.region : null;
      const rawTags = Array.isArray(policy.tags)
        ? policy.tags.filter((t): t is string => typeof t === "string" && t.length > 0)
        : [];
      const routeOps =
        Array.isArray(row.operations) && row.operations.length > 0 ? row.operations : [];
      const operations =
        routeOps.length > 0
          ? routeOps
          : modelAllowedOps.length > 0
            ? modelAllowedOps
            : fallbackCaps;

      const latency = latencyByChannel.get(row.channel_id);
      return {
        name: `${model.display_name} | ${row.channel_name}`,
        provider_name: row.channel_name,
        tag: rawTags[0] ?? row.provider_preset,
        operations,
        context_window: model.context_window,
        max_output_tokens: model.max_output_tokens,
        zdr,
        data_collection: dataCollection,
        region,
        latency_ms: latency?.avgLatencyMs ?? null,
        ttft_ms: latency?.avgTtftMs ?? null,
        pricing: publicPricing,
      };
    });

    return c.json({
      model_id: model.id,
      public_id: model.public_id,
      display_name: model.display_name,
      display_currency: displayCurrency,
      endpoints,
    });
  });
}
