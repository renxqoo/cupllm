import { bindingUsesSharedConversion } from "@gateway/ai";
import type { Operation } from "@gateway/ai/values";
import type { CompiledRatingPlan, CurrencyDecimalsMap } from "@gateway/kernel";
import type { RoutingStrategy } from "./config.ts";
import {
  RoutingHealthTracker,
  type ChannelMetricsView,
  type KeyCooldownChangeEvent,
} from "./routing-health.ts";
import {
  getActiveRuntimeOverride,
  isRouteEligible,
  rankRouteOrder,
  routeSupplierCostUsd,
  type DispatchCandidate,
  type ProviderRoutingPreferences,
} from "./routing-policy.ts";
import type {
  CatalogChannel,
  CatalogChannelKey,
  CatalogModel,
  CatalogModelRoute,
  GatewaySnapshot,
} from "./snapshot.ts";

export { type ChannelMetricsView, type KeyCooldownChangeEvent } from "./routing-health.ts";
export {
  effectiveChannelWeight,
  getActiveRuntimeOverride,
  ROUTING_EXTENSION_KEYS,
  parseRoutingExtensions,
  requiresZeroRetention,
  resolveModelSuffix,
  stripRoutingExtensions,
  type DispatchCandidate,
  type ParsedRoutingRequest,
  type ProviderRoutingPreferences,
} from "./routing-policy.ts";

type RouteSelectionInput = {
  model: CatalogModel;
  routes: readonly CatalogModelRoute[];
  pricingPlan?: CompiledRatingPlan | undefined;
  currencyDecimals?: CurrencyDecimalsMap | undefined;
  operation?: Operation | undefined;
  isStream?: boolean | undefined;
  strategy: RoutingStrategy;
  providerPrefs: ProviderRoutingPreferences | undefined;
  nowMs?: number | undefined;
  conversation?: string | undefined;
};

export class GatewayRouter {
  private readonly health: RoutingHealthTracker;

  constructor(options?: {
    now?: (() => number) | undefined;
    onKeyCooldownChange?: ((event: KeyCooldownChangeEvent) => void) | undefined;
  }) {
    this.health = new RoutingHealthTracker(options);
  }

  syncSnapshotCooldowns(snapshot: GatewaySnapshot): void {
    this.health.syncSnapshotCooldowns(snapshot);
  }

  isKeyInCooldown(key: CatalogChannelKey, nowMs?: number): boolean {
    return this.health.isKeyInCooldown(key, nowMs);
  }

  getKeyCooldownUntilMs(keyId: string): number {
    return this.health.getKeyCooldownUntilMs(keyId);
  }

  recordKeyRateLimit(keyId: string, retryAfterMs?: number): number {
    return this.health.recordKeyRateLimit(keyId, retryAfterMs);
  }

  recordKeyFailure(keyId: string, kind: "5xx" | "auth" | "network", errorCode: string): number {
    return this.health.recordKeyFailure(keyId, kind, errorCode);
  }

  recordKeySuccess(keyId: string): void {
    this.health.recordKeySuccess(keyId);
  }

  recordChannelSuccess(channelId: string, ttftMs: number, outputTokens = 0, durationMs = 0): void {
    this.health.recordChannelSuccess(channelId, ttftMs, outputTokens, durationMs);
  }

  recordChannelFailure(channelId: string): void {
    this.health.recordChannelFailure(channelId);
  }

  getChannelMetrics(channelId: string): ChannelMetricsView {
    return this.health.getChannelMetrics(channelId);
  }

  hasHealthyKey(channel: CatalogChannel, nowMs?: number): boolean {
    return this.health.hasHealthyKey(channel, nowMs);
  }

  selectHealthyKeys(channel: CatalogChannel, nowMs?: number): CatalogChannelKey[] {
    return this.health.selectHealthyKeys(channel, nowMs);
  }

  selectCandidatesForModel(input: RouteSelectionInput): DispatchCandidate[] {
    const nowMs = input.nowMs ?? this.health.currentNowMs;
    const eligible = this.selectSortedRoutes(input, true, nowMs);
    const expanded: DispatchCandidate[] = [];
    for (const route of eligible) {
      const keys = this.health.selectHealthyKeys(route.channel, nowMs, input.conversation);
      for (const channelKey of keys) {
        expanded.push({ model: input.model, route, channelKey });
      }
    }
    return expanded;
  }

  selectNominalPrimaryCandidate(input: RouteSelectionInput): DispatchCandidate | null {
    const nowMs = input.nowMs ?? this.health.currentNowMs;
    const sorted = this.selectSortedRoutes(input, false, nowMs);
    const topRoute = sorted[0];
    if (!topRoute) return null;
    const topKey = topRoute.channel.keys.find((key) => key.enabled && key.weight > 0);
    if (!topKey) return null;
    return { model: input.model, route: topRoute, channelKey: topKey };
  }

  private selectSortedRoutes(
    input: RouteSelectionInput,
    useLiveHealth: boolean,
    nowMs: number,
  ): CatalogModelRoute[] {
    const { model, pricingPlan, currencyDecimals, strategy, providerPrefs } = input;
    const operation = input.operation ?? "chat";
    const isStream = input.isStream ?? false;

    if (model.allowedOperations.length > 0 && !model.allowedOperations.includes(operation)) {
      return [];
    }

    const eligible = input.routes.filter(
      (route) =>
        isRouteEligible(route, operation, providerPrefs, nowMs) &&
        (useLiveHealth
          ? this.health.hasHealthyKey(route.channel, nowMs)
          : route.channel.keys.some((key) => key.enabled && key.weight > 0)),
    );

    if (eligible.length <= 1) return eligible;

    const orderTokens = providerPrefs?.order;
    const hasOrder = Boolean(orderTokens?.length);
    const isCost = strategy === "cost";
    const isLatency = useLiveHealth && strategy === "latency";
    const isThroughput = useLiveHealth && strategy === "throughput";

    const decorated = eligible.map((route) => {
      const override = getActiveRuntimeOverride(route.channel, nowMs);
      const metrics = useLiveHealth ? this.health.getChannelMetrics(route.channelId) : null;
      const channelPriority =
        override && override.priorityOverride !== null
          ? override.priorityOverride
          : route.channel.priority;
      const channelWeight =
        override && override.weightOverride !== null
          ? override.weightOverride
          : route.channel.weight;
      return {
        route,
        orderRank: hasOrder ? rankRouteOrder(route, orderTokens) : 0,
        supplierCost: isCost
          ? routeSupplierCostUsd(route, model, operation, pricingPlan, currencyDecimals, nowMs)
          : null,
        ewmaTtftMs: metrics ? metrics.ewmaTtftMs : 0,
        ewmaTps: metrics ? metrics.ewmaTps : 0,
        routePriority: override?.priorityOverride ?? route.priority,
        channelPriority,
        usesSharedConversion: bindingUsesSharedConversion(route.binding, operation, isStream)
          ? 1
          : 0,
        effectiveWeight: route.weight * channelWeight * (metrics ? metrics.successRate : 1),
      };
    });

    decorated.sort((a, b) => {
      if (hasOrder) {
        const orderDiff = a.orderRank - b.orderRank;
        if (orderDiff !== 0) return orderDiff;
      }
      if (isCost) {
        const leftCost = a.supplierCost;
        const rightCost = b.supplierCost;
        let costDiff: number;
        if (leftCost !== null && rightCost !== null) {
          costDiff = leftCost === rightCost ? 0 : leftCost < rightCost ? -1 : 1;
        } else if (leftCost !== null) {
          costDiff = -1;
        } else if (rightCost !== null) {
          costDiff = 1;
        } else {
          costDiff = a.route.channel.costMultiplierBps - b.route.channel.costMultiplierBps;
        }
        if (costDiff !== 0) return costDiff;
      } else if (isLatency) {
        if (a.ewmaTtftMs !== b.ewmaTtftMs) return a.ewmaTtftMs - b.ewmaTtftMs;
      } else if (isThroughput) {
        if (a.ewmaTps !== b.ewmaTps) return b.ewmaTps - a.ewmaTps;
      }
      const prioDiff = b.routePriority - a.routePriority || b.channelPriority - a.channelPriority;
      if (prioDiff !== 0) return prioDiff;
      const conversionDiff = a.usesSharedConversion - b.usesSharedConversion;
      if (conversionDiff !== 0) return conversionDiff;
      if (a.effectiveWeight !== b.effectiveWeight) return b.effectiveWeight - a.effectiveWeight;
      return a.route.id.localeCompare(b.route.id);
    });

    const out: CatalogModelRoute[] = Array.from({ length: decorated.length });
    for (let i = 0; i < decorated.length; i++) out[i] = decorated[i]!.route;
    return out;
  }
}
