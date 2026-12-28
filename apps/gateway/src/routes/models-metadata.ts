import { normalizeModelCapabilities } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import type { SettlementCurrency } from "@gateway/kernel";
import type { Hono } from "hono";
import type { GatewayHonoEnv } from "../app.ts";
import type { GatewayDeps } from "../inference/types.ts";
import { authenticateAndGuardClient, formatErrorResponse } from "../proxy.ts";
import { buildPublicPricingSummary } from "../public-pricing-summary.ts";
import { effectiveChannelWeight, getActiveRuntimeOverride } from "../routing.ts";
import { getRouteMetadata, type CatalogModel, type GatewaySnapshot } from "../snapshot.ts";

function buildPublicModelView(input: {
  model: CatalogModel;
  snapshot: GatewaySnapshot;
  currency: SettlementCurrency;
  ratedAtIso: string;
  organizationId: string;
  customerGroupId: string | null;
}) {
  const { model, snapshot, currency, ratedAtIso, organizationId, customerGroupId } = input;
  return {
    id: model.publicId,
    object: "model",
    created: Math.floor(snapshot.loadedAtMs / 1000),
    owned_by: model.providerFamily,
    display_name: model.displayName,
    context_window: model.contextWindow,
    max_output_tokens: model.maxOutputTokens,
    capabilities: normalizeModelCapabilities(model.capabilities),
    allowed_operations: model.allowedOperations,
    pricing: buildPublicPricingSummary({
      plan: snapshot.pricingPlan,
      currencyDecimals: snapshot.currencyDecimals,
      modelPublicId: model.publicId,
      operations: model.allowedOperations,
      currency,
      ratedAtIso,
      organizationId,
      customerGroupId,
    }),
  };
}

export function registerModelsMetadataRoutes(app: Hono<GatewayHonoEnv>, deps: GatewayDeps): void {
  const { snapshotStore, router, nowMs } = deps;

  app.get("/v1/models", async (c) => {
    const requestId = crypto.randomUUID();
    try {
      const { apiKey } = await authenticateAndGuardClient({
        deps,
        request: c.req.raw,
        peerIp: c.env?.peerIp,
        checkRevocationNow: true,
      });
      const snapshot = snapshotStore.get();
      const ratedAtIso = new Date(nowMs()).toISOString();
      const allowed = apiKey.allowedModels !== null ? new Set(apiKey.allowedModels) : null;
      const data = [...snapshot.modelsByPublicId.values()]
        .filter((model) => !allowed || allowed.has(model.publicId))
        .map((model) =>
          buildPublicModelView({
            model,
            snapshot,
            currency: apiKey.orgSettlementCurrency,
            ratedAtIso,
            organizationId: apiKey.organizationId,
            customerGroupId: apiKey.customerGroupId,
          }),
        );
      return c.json({ object: "list", data });
    } catch (error) {
      return formatErrorResponse("chat", error, requestId);
    }
  });

  app.get("/v1/models/:id{.+}", async (c) => {
    const requestId = crypto.randomUUID();
    try {
      const { apiKey } = await authenticateAndGuardClient({
        deps,
        request: c.req.raw,
        peerIp: c.env?.peerIp,
        checkRevocationNow: true,
      });
      const pathname = new URL(c.req.url).pathname;
      const rawTail = pathname.startsWith("/v1/models/")
        ? pathname.slice("/v1/models/".length)
        : c.req.param("id");
      const isEndpoints = rawTail.endsWith("/endpoints");
      const rawModelSegment = isEndpoints ? rawTail.slice(0, -"/endpoints".length) : rawTail;

      let modelId: string;
      try {
        modelId = decodeURIComponent(rawModelSegment).replace(/\/+$/, "");
      } catch (error) {
        if (error instanceof URIError) {
          return formatErrorResponse(
            "chat",
            new GatewayError(400, "invalid_request", "Malformed URL-encoded model identifier"),
            requestId,
          );
        }
        throw error;
      }

      const snapshot = snapshotStore.get();
      const model = snapshot.modelsByPublicId.get(modelId);
      if (
        !model ||
        (apiKey.allowedModels !== null && !apiKey.allowedModels.includes(model.publicId))
      ) {
        return formatErrorResponse(
          "chat",
          new GatewayError(404, "model_not_found", `Unknown model: ${modelId}`),
          requestId,
        );
      }

      const currentMs = nowMs();
      const ratedAtIso = new Date(currentMs).toISOString();
      if (!isEndpoints) {
        return c.json(
          buildPublicModelView({
            model,
            snapshot,
            currency: apiKey.orgSettlementCurrency,
            ratedAtIso,
            organizationId: apiKey.organizationId,
            customerGroupId: apiKey.customerGroupId,
          }),
        );
      }

      const routes = (snapshot.routesByModelId.get(model.id) ?? []).filter((route) => {
        if (!route.enabled || !route.channel.enabled || route.weight <= 0) return false;
        const override = getActiveRuntimeOverride(route.channel, currentMs);
        if (
          override &&
          (override.forcedStatus === "DISABLED" || override.forcedStatus === "DRAINING")
        ) {
          return false;
        }
        return effectiveChannelWeight(route.channel, currentMs) > 0;
      });

      const endpoints = routes.map((route) => {
        const meta = getRouteMetadata(route);
        const metrics = router.getChannelMetrics(route.channelId);
        const policy = route.channel.routingPolicy;
        const supportedOperations =
          route.operations.length > 0
            ? [...route.operations]
            : model.allowedOperations.length > 0
              ? [...model.allowedOperations]
              : [...model.capabilities];
        return {
          name: `${model.displayName} | ${route.channel.name}`,
          provider_name: route.channel.name,
          tag: meta.tags[0] ?? route.channel.providerPreset,
          context_length: model.contextWindow,
          max_completion_tokens: model.maxOutputTokens,
          supported_operations: supportedOperations,
          zdr: meta.zdr,
          data_collection: meta.dataCollection ?? (meta.zdr ? "deny" : "allow"),
          region: typeof policy.region === "string" ? policy.region : null,
          latency_ms: metrics.samples > 0 ? Math.round(metrics.ewmaTtftMs * 100) / 100 : null,
          throughput_tps:
            metrics.samples > 0 && metrics.ewmaTps > 0
              ? Math.round(metrics.ewmaTps * 100) / 100
              : null,
          pricing: buildPublicPricingSummary({
            plan: snapshot.pricingPlan,
            currencyDecimals: snapshot.currencyDecimals,
            modelPublicId: model.publicId,
            operations: route.operations.length > 0 ? route.operations : model.allowedOperations,
            currency: apiKey.orgSettlementCurrency,
            ratedAtIso,
            organizationId: apiKey.organizationId,
            customerGroupId: apiKey.customerGroupId,
            channelId: route.channelId,
          }),
        };
      });

      return c.json({
        data: {
          id: model.publicId,
          name: model.displayName,
          endpoints,
        },
      });
    } catch (error) {
      return formatErrorResponse("chat", error, requestId);
    }
  });
}
