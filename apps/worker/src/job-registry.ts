import type { QuotaGuard } from "@gateway/billing";
import { restoreSystemEvents } from "@gateway/db";
import type { PricingSyncSource } from "@gateway/providers";
import {
  createTransport,
  publishConfigEpoch,
  VertexTokens,
  type EncryptionKeyring,
} from "@gateway/runtime";
import { RedisClient, type SQL } from "bun";
import { runAlertsAndMailJob, type MailSender } from "./alerts-and-mail-job.ts";
import { runAsyncTasksJob } from "./async-tasks-job.ts";
import { runBillingMaintenance } from "./billing-maintenance-job.ts";
import { runChannelHealthJob, type ConfigInvalidator } from "./channel-health-job.ts";
import type { WorkerMetrics } from "./metrics.ts";
import { runOrphanHoldsSweep } from "./orphan-holds-job.ts";
import { runPricingSyncJob } from "./pricing-sync-job.ts";
import { runRollupsRefresh } from "./rollups-job.ts";
import {
  deleteExpiredResponseEvents,
  deleteExpiredStoredResponses,
} from "./stored-responses-job.ts";
import { deleteExpiredSystemEvents } from "./system-events-job.ts";
import { runUsageMonitorJob } from "./usage-monitor-job.ts";

export type WorkerLaneName =
  | "rollups"
  | "holds"
  | "maintenance"
  | "systemEvents"
  | "health"
  | "asyncTasks"
  | "alerts"
  | "usageMonitor"
  | "pricing";

export type WorkerTickResult = {
  readonly isLeader: boolean;
  readonly holdsSwept: number;
  readonly rollupRowsProcessed: number;
  readonly expiredGrants: number;
  readonly expiredSubscriptions: number;
  readonly resetSubscriptions: number;
  readonly partitionRunwayMonths: number;
  readonly keysRecovered: number;
  readonly channelsAutoDisabled: number;
  readonly pricingModelsUpdated: number;
  readonly asyncTasksPolled: number;
  readonly asyncTasksRefunded: number;
  readonly alertsDelivered: number;
  readonly mailJobsSent: number;
  readonly usageMonitorFindings: number;
};

export type ScheduledWorkerJob = {
  readonly lane: WorkerLaneName;
  readonly intervalMs: number;
  readonly run: () => Promise<void>;
};

export type WorkerJobRegistryOptions = {
  readonly db: SQL;
  readonly quotaGuard: QuotaGuard | null;
  readonly metrics: WorkerMetrics;
  readonly redisUrl?: string | undefined;
  readonly redisKeyPrefix: string;
  readonly keyring: EncryptionKeyring | null;
  readonly targetRunway: number;
  readonly hasSystemEventSpool: boolean;
  readonly reportJobFailure: (job: string, error: unknown) => void;
  readonly orphanSweepIntervalMs?: number | undefined;
  readonly reconcileIntervalMs?: number | undefined;
  readonly systemEventRestoreIntervalMs?: number | undefined;
  readonly rollupIntervalMs?: number | undefined;
  readonly billingMaintenanceIntervalMs?: number | undefined;
  readonly channelHealthIntervalMs?: number | undefined;
  readonly asyncTasksIntervalMs?: number | undefined;
  readonly alertsIntervalMs?: number | undefined;
  readonly usageMonitorIntervalMs?: number | undefined;
  readonly requestLogRetentionDays?: number | undefined;
  readonly pricingSyncIntervalMs?: number | undefined;
  readonly pricingSyncSource?: PricingSyncSource | undefined;
  readonly pricingSyncUrl?: string | undefined;
  readonly pricingSyncMarkupBps?: number | undefined;
  readonly alertWebhookUrl?: string | undefined;
  readonly alertSigningSecret?: string | undefined;
  readonly allowPrivateWebhooks?: boolean | undefined;
  readonly mailSender?: MailSender | undefined;
  readonly allowPrivateUpstream?: boolean | undefined;
  readonly privateUpstreamCidrs?: readonly string[] | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
};

export type WorkerJobRegistry = {
  runInitialMaintenance(): Promise<void>;
  runTick(includePricingSync: boolean): Promise<WorkerTickResult>;
  buildScheduledJobs(): ScheduledWorkerJob[];
  close(): void;
};

export function createWorkerJobRegistry(options: WorkerJobRegistryOptions): WorkerJobRegistry {
  const { db, quotaGuard, metrics, redisKeyPrefix, keyring, targetRunway, reportJobFailure } =
    options;
  let pubClient: RedisClient | null = null;
  let asyncTransport: ReturnType<typeof createTransport> | null = null;
  const vertexTokens = new VertexTokens();

  function getAsyncTransport(): ReturnType<typeof createTransport> {
    asyncTransport ??= createTransport(16);
    return asyncTransport;
  }

  const invalidateConfig: ConfigInvalidator = async () => {
    if (quotaGuard) {
      await quotaGuard
        .publishConfigEpoch()
        .catch((error: unknown) => reportJobFailure("config_invalidation", error));
      return;
    }
    if (!options.redisUrl) return;
    try {
      if (!pubClient) {
        pubClient = new RedisClient(options.redisUrl, {
          connectionTimeout: 2000,
          autoReconnect: true,
          maxRetries: 2,
        });
      }
      if (!pubClient.connected) {
        await pubClient.connect();
      }
      const epochRaw = await pubClient.send("INCR", [`${redisKeyPrefix}:config:epoch`]);
      const epoch = Number(epochRaw) || 0;
      await publishConfigEpoch(pubClient, redisKeyPrefix, epoch);
    } catch (error) {
      reportJobFailure("config_invalidation", error);
    }
  };

  const runRollups = async () => {
    const res = await runRollupsRefresh(db);
    metrics.recordRollups(res.processedRows);
    return res;
  };

  const runHolds = async (forceReconcile: boolean) => {
    const res = await runOrphanHoldsSweep(db, quotaGuard, { forceReconcile });
    metrics.recordHolds(res.holdsSwept, res.settlementsRecovered, res.settlementsRefused);
    return res;
  };

  const runMaintenance = async (includeCleanup: boolean) => {
    const res = await runBillingMaintenance(db, quotaGuard, {
      partitionRunwayMonths: targetRunway,
      requestLogRetentionDays: options.requestLogRetentionDays,
    });
    if (includeCleanup) {
      await deleteExpiredStoredResponses(db);
      await deleteExpiredResponseEvents(db);
      await deleteExpiredSystemEvents(db);
    }
    metrics.recordMaintenance(res.expiredGrantCount, res.partitionRunwayMonths);
    return res;
  };

  const runChannelHealth = async () => {
    const res = await runChannelHealthJob(db, {
      keyring,
      quotaGuard,
      invalidateConfig,
      alertWebhookUrl: options.alertWebhookUrl,
      alertSigningSecret: options.alertSigningSecret,
      allowPrivateWebhooks: options.allowPrivateWebhooks,
      allowPrivateUpstream: options.allowPrivateUpstream,
      privateUpstreamCidrs: options.privateUpstreamCidrs,
      fetchImpl: options.fetchImpl,
    });
    metrics.recordChannelHealth(res.keysRecovered, res.channelsAutoDisabled);
    return res;
  };

  const runAsyncTasks = async () => {
    const res = await runAsyncTasksJob(db, {
      quotaGuard,
      keyring,
      transport: getAsyncTransport(),
      vertexTokens,
      allowPrivateUpstream: options.allowPrivateUpstream,
      privateUpstreamCidrs: options.privateUpstreamCidrs,
    });
    metrics.recordAsyncTasks(res.tasksPolled, res.tasksRefunded);
    return res;
  };

  const runAlertsAndMail = async () => {
    const res = await runAlertsAndMailJob(db, {
      keyring,
      allowPrivateWebhooks: options.allowPrivateWebhooks,
      privateWebhookCidrs: [],
      webhookSigningSecret: options.alertSigningSecret,
      fetchImpl: options.fetchImpl,
      mailSender: options.mailSender,
    });
    metrics.recordAlertsAndMail(res.webhooksDelivered, res.mailJobsSent);
    return res;
  };

  const runUsageMonitor = async () => {
    const res = await runUsageMonitorJob(db);
    metrics.recordUsageMonitor(res.findingsCreated);
    return res;
  };

  const runPricingSync = async (source: PricingSyncSource) => {
    const res = await runPricingSyncJob(db, {
      source,
      catalogUrl: options.pricingSyncUrl,
      markupBps: options.pricingSyncMarkupBps,
      allowPrivateUpstream: options.allowPrivateUpstream,
      privateUpstreamCidrs: options.privateUpstreamCidrs,
      invalidateConfig,
    });
    metrics.recordPricingSync(res.updatedModels);
    return res;
  };

  return {
    async runInitialMaintenance() {
      await runMaintenance(false);
    },

    async runTick(includePricingSync: boolean): Promise<WorkerTickResult> {
      const rollups = await runRollups();
      const holds = await runHolds(true);
      const maintenance = await runMaintenance(false);
      const health = await runChannelHealth();
      const asyncTasks = await runAsyncTasks();
      const alerts = await runAlertsAndMail();
      const monitor = await runUsageMonitor();

      let pricingModelsUpdated = 0;
      if (includePricingSync && options.pricingSyncSource) {
        const sync = await runPricingSync(options.pricingSyncSource);
        pricingModelsUpdated = sync.updatedModels;
      }

      return {
        isLeader: true,
        holdsSwept: holds.holdsSwept,
        rollupRowsProcessed: rollups.processedRows,
        expiredGrants: maintenance.expiredGrantCount,
        expiredSubscriptions: maintenance.expiredSubscriptions,
        resetSubscriptions: maintenance.resetSubscriptions,
        partitionRunwayMonths: metrics.getPartitionRunwayMonths(),
        keysRecovered: health.keysRecovered,
        channelsAutoDisabled: health.channelsAutoDisabled,
        pricingModelsUpdated,
        asyncTasksPolled: asyncTasks.tasksPolled,
        asyncTasksRefunded: asyncTasks.tasksRefunded,
        alertsDelivered: alerts.webhooksDelivered,
        mailJobsSent: alerts.mailJobsSent,
        usageMonitorFindings: monitor.findingsCreated,
      };
    },

    buildScheduledJobs(): ScheduledWorkerJob[] {
      let lastReconcileAtMs = 0;
      const reconcileIntervalMs = options.reconcileIntervalMs ?? 60_000;
      const jobs: ScheduledWorkerJob[] = [
        {
          lane: "rollups",
          intervalMs: options.rollupIntervalMs ?? 1_000,
          run: async () => {
            await runRollups();
          },
        },
        {
          lane: "holds",
          intervalMs: options.orphanSweepIntervalMs ?? 30_000,
          run: async () => {
            const nowMs = Date.now();
            const shouldReconcile = nowMs - lastReconcileAtMs >= reconcileIntervalMs;
            const res = await runHolds(shouldReconcile);
            if (shouldReconcile || res.holdsSwept > 0) lastReconcileAtMs = nowMs;
          },
        },
      ];
      if (options.hasSystemEventSpool) {
        jobs.push({
          lane: "systemEvents",
          intervalMs: options.systemEventRestoreIntervalMs ?? 5_000,
          run: () => restoreSystemEvents(db),
        });
      }
      jobs.push(
        {
          lane: "maintenance",
          intervalMs: options.billingMaintenanceIntervalMs ?? 60_000,
          run: async () => {
            await runMaintenance(true);
          },
        },
        {
          lane: "health",
          intervalMs: options.channelHealthIntervalMs ?? 30_000,
          run: async () => {
            await runChannelHealth();
          },
        },
        {
          lane: "asyncTasks",
          intervalMs: options.asyncTasksIntervalMs ?? 10_000,
          run: async () => {
            await runAsyncTasks();
          },
        },
        {
          lane: "alerts",
          intervalMs: options.alertsIntervalMs ?? 30_000,
          run: async () => {
            await runAlertsAndMail();
          },
        },
        {
          lane: "usageMonitor",
          intervalMs: options.usageMonitorIntervalMs ?? 60_000,
          run: async () => {
            await runUsageMonitor();
          },
        },
      );
      if ((options.pricingSyncIntervalMs ?? 0) > 0 && options.pricingSyncSource) {
        const source = options.pricingSyncSource;
        jobs.push({
          lane: "pricing",
          intervalMs: options.pricingSyncIntervalMs!,
          run: async () => {
            await runPricingSync(source);
          },
        });
      }
      return jobs;
    },

    close() {
      if (pubClient) {
        pubClient.close();
        pubClient = null;
      }
      if (asyncTransport) {
        asyncTransport.close();
        asyncTransport = null;
      }
    },
  };
}
