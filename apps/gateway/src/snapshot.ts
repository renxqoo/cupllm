import { reportSystemEvent } from "@gateway/db";
import { compileRatingPlan, DEFAULT_CURRENCY_DECIMALS } from "@gateway/kernel";
import {
  configInvalidateChannel,
  createManagedRedisSubscriber,
  type ManagedRedisSubscriber,
} from "@gateway/runtime";
import { loadGatewaySnapshot } from "./snapshot-loader.ts";
import { createBoundaryTimer, parsePlatformSettings } from "./snapshot-parse.ts";
import type {
  GatewaySnapshot,
  SnapshotReloadReason,
  SnapshotStore,
  SnapshotStoreOptions,
} from "./snapshot-types.ts";

export { loadGatewaySnapshot } from "./snapshot-loader.ts";
export {
  getRouteMetadata,
  type CatalogChannel,
  type CatalogChannelKey,
  type CatalogModel,
  type CatalogModelRoute,
  type ChannelRuntimeOverride,
  type GatewaySnapshot,
  type OrgRoutingPreference,
  type ParsedFallbackSubsidyPolicy,
  type PlatformSettings,
  type RouteProfile,
  type SnapshotReloadMeta,
  type SnapshotReloadReason,
  type SnapshotStore,
  type SnapshotStoreOptions,
} from "./snapshot-types.ts";

export function createSnapshotStore(options: SnapshotStoreOptions): SnapshotStore {
  const { db, keyring, quotaGuard, redisUrl, redisKeyPrefix, refreshIntervalMs } = options;
  let current: GatewaySnapshot = {
    loadedAtMs: 0,
    configEpoch: 0,
    overdraftSuspended: true,
    settings: parsePlatformSettings([]),
    modelsByPublicId: new Map(),
    modelsById: new Map(),
    servicesBySlug: new Map(),
    channelsById: new Map(),
    routesByModelId: new Map(),
    routingPrefsByOrgId: new Map(),
    orgModelRateLimitsByKey: new Map(),
    keyModelRateLimitsByKey: new Map(),
    pricingPlan: compileRatingPlan({ rateCards: [] }),
    currencyDecimals: { ...DEFAULT_CURRENCY_DECIMALS },
    pricingMetaByModelId: new Map(),
  };
  let inflightReload: Promise<GatewaySnapshot> | null = null;
  let queuedReload: Promise<GatewaySnapshot> | null = null;
  let queuedReason: SnapshotReloadReason | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  const pricingTransitionTimer = createBoundaryTimer();
  let subscriber: ManagedRedisSubscriber | null = null;
  let hadSubscriberDisconnect = false;
  let closed = false;

  function mergeReason(
    prev: SnapshotReloadReason | null,
    next: SnapshotReloadReason,
  ): SnapshotReloadReason {
    if (prev === "manual" || next === "manual") return "manual";
    if (prev === "epoch" || next === "epoch") return "epoch";
    if (prev === "start" || next === "start") return "start";
    return "timer";
  }

  async function performReload(reason: SnapshotReloadReason): Promise<GatewaySnapshot> {
    const prevEpoch = current.configEpoch;
    const epoch = await quotaGuard.getConfigEpoch().catch(() => current.configEpoch);
    const next = await loadGatewaySnapshot(db, keyring, epoch, current);
    current = next;
    if (!closed) {
      pricingTransitionTimer.schedule(next.nextPricingTransitionDelayMs, () => {
        if (!closed) void reloadWithReason("timer").catch(() => undefined);
      });
    }
    options.onReload?.(next, { reason, epochChanged: next.configEpoch !== prevEpoch });
    return next;
  }

  function queueReload(running: Promise<GatewaySnapshot>): Promise<GatewaySnapshot> {
    return running
      .catch(() => undefined)
      .then(() => {
        const nextReason = queuedReason ?? "timer";
        queuedReason = null;
        queuedReload = null;
        return closed ? current : reloadWithReason(nextReason);
      });
  }

  function reloadWithReason(reason: SnapshotReloadReason): Promise<GatewaySnapshot> {
    if (inflightReload) {
      queuedReason = mergeReason(queuedReason, reason);
      queuedReload ??= queueReload(inflightReload);
      return queuedReload;
    }
    inflightReload = performReload(reason)
      .catch((error: unknown) => {
        reportSystemEvent(db, {
          service: "gateway",
          code: "snapshot_reload_failed",
          error,
          detail: { reason },
        });
        throw error;
      })
      .finally(() => {
        inflightReload = null;
      });
    return inflightReload;
  }

  function reload(): Promise<GatewaySnapshot> {
    return reloadWithReason("manual");
  }

  function notifyEpoch(observedEpoch: number): void {
    if (!closed && observedEpoch > current.configEpoch) {
      void reloadWithReason("epoch").catch(() => undefined);
    }
  }

  async function startSubscriber(): Promise<void> {
    if (!redisUrl) return;
    subscriber = createManagedRedisSubscriber({
      redisUrl,
      channels: configInvalidateChannel(redisKeyPrefix),
      reconnectDelayMs: Math.min(refreshIntervalMs, 5_000),
      onMessage: () => {
        if (!closed) void reloadWithReason("epoch").catch(() => undefined);
      },
      onReady: () => {
        if (hadSubscriberDisconnect && !closed) {
          hadSubscriberDisconnect = false;
          void reloadWithReason("epoch").catch(() => undefined);
        }
      },
      onDisconnect: () => {
        hadSubscriberDisconnect = true;
      },
    });
    await subscriber.ensureConnected();
  }

  return {
    get: () => current,
    reload,
    notifyEpoch,
    async start() {
      closed = false;
      hadSubscriberDisconnect = false;
      await reloadWithReason("start");
      await startSubscriber();
      refreshTimer = setInterval(() => {
        if (closed) return;
        if (subscriber && !subscriber.isReady()) {
          void subscriber.ensureConnected();
        }
        void reloadWithReason("timer").catch(() => undefined);
      }, refreshIntervalMs);
      refreshTimer.unref();
    },
    async close() {
      closed = true;
      pricingTransitionTimer.clear();
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
      if (subscriber) {
        const sub = subscriber;
        subscriber = null;
        sub.close();
      }
      await inflightReload?.catch(() => undefined);
    },
  };
}
