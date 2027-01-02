import { parseGeminiActionPath, parseGeminiCountTokensModel } from "@gateway/ai";
import {
  createRedisEdgeIpGuard,
  createRedisQuotaGuard,
  createSettlementBatcher,
  type EdgeIpGuard,
  type QuotaGuard,
} from "@gateway/billing";
import {
  apiServiceMethods,
  GatewayError,
  geminiModelRoutePrefixes,
  publicInferencePaths,
  publicServicesPath,
} from "@gateway/contracts";
import {
  createSystemEventSpool,
  flushSystemEvents,
  useSystemEventSpool,
  reportSystemEvent,
  checkDbReadiness,
  getPartitionRunwayMonths,
} from "@gateway/db";
import { createModerationWebhookClient, createPiiGuard } from "@gateway/providers";
import {
  applyApiSecurityHeaders,
  createTransport,
  Lifecycle,
  VertexTokens,
} from "@gateway/runtime";
import type { SQL } from "bun";
import { Hono } from "hono";
import { createApiKeyUsageTracker } from "./api-key-usage-tracker.ts";
import { registerAsyncTaskRoutes } from "./async-tasks.ts";
import { createApiKeyCache } from "./auth.ts";
import type { GatewayConfig } from "./config.ts";
import type { GatewayDeps } from "./inference/types.ts";
import { createKeyCooldownPersister } from "./key-cooldown-persister.ts";
import { createGatewayMetrics } from "./metrics.ts";
import { formatErrorResponse, proxyCountTokensRequest, proxyInferenceRequest } from "./proxy.ts";
import { registerPublicMetadataRoutes } from "./public-metadata.ts";
import { createRequestLogSpool } from "./request-log-spool.ts";
import { createRequestLogWriter } from "./request-log-writer.ts";
import { GatewayRouter } from "./routing.ts";
import { createSnapshotStore } from "./snapshot.ts";
import { registerConversationRoutes } from "./conversation-routes.ts";
import { registerProviderFileRoutes } from "./provider-file-routes.ts";
import { registerStoredResponseRoutes } from "./stored-response-routes.ts";
import { readServiceTarget } from "./services/call.ts";
import { createRequestBodyBudget } from "./inference/request-body.ts";
import { createSessionEvidenceStore } from "./session-evidence.ts";
import { createSubsidyBudgetTracker } from "./subsidy.ts";

export type GatewayHonoEnv = {
  Bindings: {
    peerIp?: string | undefined;
    onDispatch?: ((maxTimeoutMs?: number) => void) | undefined;
  };
};

export type CreateGatewayAppOptions = {
  readonly db: SQL;
  readonly config: GatewayConfig;
  readonly quotaGuard?: QuotaGuard | undefined;
  readonly edgeIpGuard?: EdgeIpGuard | undefined;
  readonly router?: GatewayRouter | undefined;
  readonly nowMs?: (() => number) | undefined;
};

export type GatewayInstance = {
  readonly app: Hono<GatewayHonoEnv>;
  readonly deps: GatewayDeps;
  start(): Promise<void>;
  flushRequestLogs(): Promise<void>;
  flushApiKeyUsage(): Promise<void>;
  close(): Promise<void>;
};

export function createGatewayApp(options: CreateGatewayAppOptions): GatewayInstance {
  const { db, config } = options;
  const metrics = createGatewayMetrics();
  const ownsQuotaGuard = !options.quotaGuard;
  const quotaGuard =
    options.quotaGuard ??
    createRedisQuotaGuard(config.redisUrl, {
      keyPrefix: config.redisKeyPrefix,
      defaultHoldTtlMs: config.holdTtlMs,
      defaultGwId: config.instanceId,
      onReserveTiming(queueMs, roundTripMs) {
        metrics.recordPhase("reserve_queue", queueMs);
        metrics.recordPhase("reserve_redis", roundTripMs);
      },
    });

  const settlementBatcher = createSettlementBatcher(db, quotaGuard, {
    lanes: config.settlementLanes,
    lowLoadFlushMs: config.adaptiveLowFlushMs,
    highLoadFlushMs: config.adaptiveHighFlushMs,
    maxBatchSize: config.batchMaxSize,
    onWalletTiming(queueMs, txMs) {
      metrics.recordPhase("wallet_queue", queueMs);
      metrics.recordPhase("wallet_tx", txMs);
    },
  });

  const nowMs = options.nowMs ?? (() => Date.now());
  const ownsEdgeIpGuard = !options.edgeIpGuard;
  const edgeIpGuard =
    options.edgeIpGuard ??
    createRedisEdgeIpGuard(config.redisUrl, { keyPrefix: config.redisKeyPrefix });
  const keyCooldowns = createKeyCooldownPersister(db, nowMs);
  const systemEventSpool = createSystemEventSpool(config.redisUrl, config.redisKeyPrefix);
  useSystemEventSpool(db, systemEventSpool);

  const router =
    options.router ??
    new GatewayRouter({
      now: nowMs,
      onKeyCooldownChange: keyCooldowns.enqueue,
    });

  const apiKeyCache = createApiKeyCache(db, {
    ttlMs: config.apiKeyCacheTtlMs,
    topupHoldDays: () => snapshotStore.get().settings.overdraft.topupHoldDays,
  });
  const apiKeyUsageTracker = createApiKeyUsageTracker(db, { nowMs });
  let overdraftSuspended = false;
  const snapshotStore = createSnapshotStore({
    db,
    keyring: config.encryptionKeyring,
    quotaGuard,
    redisUrl: config.redisUrl,
    redisKeyPrefix: config.redisKeyPrefix,
    refreshIntervalMs: config.snapshotRefreshMs,
    onReload: (snapshot, meta) => {
      router.syncSnapshotCooldowns(snapshot);
      const suspended =
        snapshot.settings.reservationCacheMode === "on" && snapshot.overdraftSuspended;
      metrics.setOverdraftSuspended(suspended);
      if (suspended && !overdraftSuspended)
        reportSystemEvent(db, { service: "gateway", code: "overdraft_suspended" });
      overdraftSuspended = suspended;
      if (meta.epochChanged || meta.reason === "epoch" || meta.reason === "manual") {
        apiKeyCache.clear();
      }
    },
  });
  const requestLogWriter = createRequestLogWriter({
    db,
    spool:
      config.inferenceLogMode === "off"
        ? undefined
        : createRequestLogSpool(config.redisUrl, config.redisKeyPrefix),
    mode: config.inferenceLogMode,
    metrics,
  });
  const subsidyTracker = createSubsidyBudgetTracker(quotaGuard);
  const sessionEvidence = createSessionEvidenceStore(config.redisUrl, config.redisKeyPrefix);
  const transport = createTransport(config.upstreamMaxConnections, {
    dialConcurrency: config.upstreamDialConcurrency,
  });
  const vertexTokens = new VertexTokens();
  const lifecycle = new Lifecycle(config.maxInFlight);
  const piiGuard = createPiiGuard({ mode: config.piiGuardMode });
  const moderationWebhook = config.moderationWebhookUrl
    ? createModerationWebhookClient({
        url: config.moderationWebhookUrl,
        timeoutMs: config.moderationWebhookTimeoutMs,
        failurePolicy: config.moderationFailurePolicy,
        allowPrivate: config.allowPrivateUpstream,
        privateCidrs: config.privateUpstreamCidrs,
      })
    : null;

  const pendingSettlements = new Set<Promise<void>>();
  const trackPendingSettlement = (work: Promise<void>): void => {
    const tracked = work.finally(() => {
      pendingSettlements.delete(tracked);
    });
    pendingSettlements.add(tracked);
  };

  const deps: GatewayDeps = {
    bodyBudget: createRequestBodyBudget(config.maxInFlightBodyBytes),
    db,
    quotaGuard,
    edgeIpGuard,
    settlementBatcher,
    trackPendingSettlement,
    snapshotStore,
    apiKeyCache,
    apiKeyUsageTracker,
    router,
    metrics,
    transport,
    vertexTokens,
    lifecycle,
    piiGuard,
    moderationWebhook,
    requestLogWriter,
    subsidyTracker,
    sessionEvidence,
    config,
    nowMs,
  };

  const app = new Hono<GatewayHonoEnv>();

  app.use("*", async (c, next) => {
    await next();
    try {
      applyApiSecurityHeaders(c.res.headers, { defaultNoStore: true });
    } catch {
      const cloned = new Headers(c.res.headers);
      applyApiSecurityHeaders(cloned, { defaultNoStore: true });
      c.res = new Response(c.res.body, {
        status: c.res.status,
        statusText: c.res.statusText,
        headers: cloned,
      });
    }
  });

  app.get("/livez", (c) => c.json({ status: "ok", instance_id: config.instanceId }));

  app.get("/readyz", async (c) => {
    if (!lifecycle.accepting) {
      return c.json({ status: "draining", instance_id: config.instanceId }, 503);
    }
    const [dbReady, runwayMonths, redisOk] = await Promise.all([
      checkDbReadiness(db),
      getPartitionRunwayMonths(db).catch(() => 0),
      quotaGuard.ping().catch(() => false),
    ]);
    const ready = dbReady.ok && runwayMonths >= 1 && redisOk;
    return c.json(
      {
        status: ready ? "ready" : "not_ready",
        instance_id: config.instanceId,
        db: dbReady,
        partition_runway_months: runwayMonths,
        redis_ok: redisOk,
        config_epoch: snapshotStore.get().configEpoch,
      },
      ready ? 200 : 503,
    );
  });

  app.get(
    "/metrics",
    () =>
      new Response(metrics.renderPrometheus(), {
        status: 200,
        headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
      }),
  );

  registerPublicMetadataRoutes(app, deps);
  registerAsyncTaskRoutes(app, deps);
  registerStoredResponseRoutes(app, deps);
  registerConversationRoutes(app, deps);
  registerProviderFileRoutes(app, deps);

  app.post(`${publicInferencePaths.messages}/count_tokens`, (c) =>
    proxyCountTokensRequest({
      deps,
      request: c.req.raw,
      protocol: "messages",
      peerIp: c.env?.peerIp,
    }),
  );

  app.post(`${publicInferencePaths.responses}/input_tokens`, (c) =>
    proxyCountTokensRequest({
      deps,
      request: c.req.raw,
      protocol: "responses",
      peerIp: c.env?.peerIp,
    }),
  );

  for (const [opName, path] of Object.entries(publicInferencePaths) as [
    keyof typeof publicInferencePaths,
    string,
  ][]) {
    app.post(path, (c) =>
      proxyInferenceRequest({
        onDispatch: c.env?.onDispatch,
        deps,
        request: c.req.raw,
        operation: opName,
        peerIp: c.env?.peerIp,
      }),
    );
  }

  app.on([...apiServiceMethods], `${publicServicesPath}/:slug/:path{.+}`, (c) =>
    proxyInferenceRequest({
      onDispatch: c.env?.onDispatch,
      deps,
      request: c.req.raw,
      operation: "services",
      service: readServiceTarget(c.req.url),
      peerIp: c.env?.peerIp,
    }),
  );

  for (const prefix of geminiModelRoutePrefixes) {
    app.post(`${prefix}:action`, (c) => {
      const action = c.req.param("action");
      const countModel = parseGeminiCountTokensModel(action);
      if (countModel) {
        return proxyCountTokensRequest({
          deps,
          request: c.req.raw,
          protocol: "gemini",
          modelFromPath: countModel,
          peerIp: c.env?.peerIp,
        });
      }
      const parsed = parseGeminiActionPath(action);
      if (!parsed) {
        return formatErrorResponse(
          "gemini",
          new GatewayError(404, "not_found", "Unsupported Gemini action"),
          crypto.randomUUID(),
        );
      }
      return proxyInferenceRequest({
        onDispatch: c.env?.onDispatch,
        deps,
        request: c.req.raw,
        operation: "gemini",
        modelFromPath: parsed.model,
        streamFromPath: parsed.stream,
        peerIp: c.env?.peerIp,
      });
    });
  }

  app.notFound((c) => c.json({ error: { code: "not_found", message: "Route not found" } }, 404));

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  return {
    app,
    deps,
    async start() {
      closed = false;
      keyCooldowns.start();
      requestLogWriter.start();
      apiKeyUsageTracker.start();
      await snapshotStore.start();
      const logHeartbeatError = (error: unknown) => {
        reportSystemEvent(db, {
          service: "gateway",
          code: "heartbeat_failed",
          subject: config.instanceId,
          error,
        });
      };
      await quotaGuard.heartbeat(config.instanceId, 15).catch(logHeartbeatError);
      heartbeatTimer = setInterval(() => {
        if (closed) return;
        void quotaGuard.heartbeat(config.instanceId, 15).catch(logHeartbeatError);
      }, 5_000);
      heartbeatTimer.unref();
    },
    async flushRequestLogs() {
      await requestLogWriter.flush();
    },
    async flushApiKeyUsage() {
      await apiKeyUsageTracker.flush();
    },
    async close() {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      await lifecycle.drain(5_000, 15_000);
      await keyCooldowns.close();
      await settlementBatcher.drain();
      while (pendingSettlements.size > 0) {
        await Promise.allSettled(pendingSettlements);
      }
      await requestLogWriter.close();
      sessionEvidence.close();
      await apiKeyUsageTracker.close();
      await snapshotStore.close();
      moderationWebhook?.close();
      transport.close();
      apiKeyCache.clear();
      await flushSystemEvents(db);
      systemEventSpool.close();
      if (ownsEdgeIpGuard) {
        await edgeIpGuard.close().catch(() => undefined);
      }
      if (ownsQuotaGuard) {
        await quotaGuard.close().catch(() => undefined);
      }
    },
  };
}
