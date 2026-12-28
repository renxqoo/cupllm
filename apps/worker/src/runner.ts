import type { QuotaGuard } from "@gateway/billing";
import {
  createSystemEventSpool,
  flushSystemEvents,
  getPartitionRunwayMonths,
  reportSystemEvent,
  useSystemEventSpool,
} from "@gateway/db";
import type { PricingSyncSource } from "@gateway/providers";
import type { EncryptionKeyring } from "@gateway/runtime";
import type { SQL } from "bun";
import type { MailSender } from "./alerts-and-mail-job.ts";
import { createWorkerHttpHandler } from "./http-server.ts";
import {
  createWorkerJobRegistry,
  type WorkerLaneName,
  type WorkerTickResult,
} from "./job-registry.ts";
import { createWorkerLeaderLock } from "./leader-lock.ts";
import { createWorkerMetrics, type WorkerStatusSnapshot } from "./metrics.ts";

export { createWorkerHttpHandler, type WorkerTickResult };

export type WorkerRunnerOptions = {
  readonly db: SQL;
  readonly quotaGuard?: QuotaGuard | null | undefined;
  readonly redisUrl?: string | undefined;
  readonly redisKeyPrefix?: string | undefined;
  readonly keyring?: EncryptionKeyring | null | undefined;
  readonly leaderLockKey?: number | undefined;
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
  readonly partitionRunwayTargetMonths?: number | undefined;
  readonly alertWebhookUrl?: string | undefined;
  readonly alertSigningSecret?: string | undefined;
  readonly allowPrivateWebhooks?: boolean | undefined;
  readonly mailSender?: MailSender | undefined;
  readonly allowPrivateUpstream?: boolean | undefined;
  readonly privateUpstreamCidrs?: readonly string[] | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
};

export type WorkerRunner = {
  isLeader(): boolean;
  status(): WorkerStatusSnapshot;
  metrics(): string;
  runOnce(options?: {
    readonly includePricingSync?: boolean | undefined;
  }): Promise<WorkerTickResult>;
  start(): Promise<void>;
  stop(): Promise<void>;
};

export function createWorkerRunner(options: WorkerRunnerOptions): WorkerRunner {
  const { db } = options;
  const quotaGuard = options.quotaGuard ?? null;
  const redisKeyPrefix = options.redisKeyPrefix ?? "stg";
  const leaderLockKey = options.leaderLockKey ?? 88421001;
  const targetRunway = options.partitionRunwayTargetMonths ?? 3;

  let running = false;
  let stopped = false;

  const leaderLock = createWorkerLeaderLock(db, leaderLockKey);
  const metrics = createWorkerMetrics();

  const timers: ReturnType<typeof setInterval>[] = [];
  const lanes: Record<WorkerLaneName, Promise<void>> = {
    rollups: Promise.resolve(),
    holds: Promise.resolve(),
    maintenance: Promise.resolve(),
    systemEvents: Promise.resolve(),
    health: Promise.resolve(),
    asyncTasks: Promise.resolve(),
    alerts: Promise.resolve(),
    usageMonitor: Promise.resolve(),
    pricing: Promise.resolve(),
  };

  const systemEventSpool = options.redisUrl
    ? createSystemEventSpool(options.redisUrl, redisKeyPrefix)
    : undefined;
  if (systemEventSpool) useSystemEventSpool(db, systemEventSpool);

  const reportJobFailure = (job: string, error: unknown): void =>
    reportSystemEvent(db, { service: "worker", code: "worker_job_failed", subject: job, error });

  const jobs = createWorkerJobRegistry({
    ...options,
    db,
    quotaGuard,
    metrics,
    redisKeyPrefix,
    keyring: options.keyring ?? null,
    targetRunway,
    hasSystemEventSpool: Boolean(systemEventSpool),
    reportJobFailure,
  });

  function scheduleLane(lane: WorkerLaneName, intervalMs: number, task: () => Promise<void>): void {
    let pending = false;
    const timer = setInterval(() => {
      if (stopped || pending) return;
      pending = true;
      lanes[lane] = lanes[lane]
        .then(async () => {
          if (stopped) return;
          if (!(await leaderLock.ensureLeadership())) return;
          await task();
        })
        .catch((error: unknown) => {
          reportJobFailure(lane, error);
        })
        .finally(() => {
          pending = false;
        });
    }, intervalMs);
    timer.unref();
    timers.push(timer);
  }

  async function runOnce(runOpts?: {
    readonly includePricingSync?: boolean | undefined;
  }): Promise<WorkerTickResult> {
    const leader = await leaderLock.ensureLeadership();
    if (!leader) {
      const runway = await getPartitionRunwayMonths(db).catch(() =>
        metrics.getPartitionRunwayMonths(),
      );
      metrics.setPartitionRunwayMonths(runway);
      return {
        isLeader: false,
        holdsSwept: 0,
        rollupRowsProcessed: 0,
        expiredGrants: 0,
        expiredSubscriptions: 0,
        resetSubscriptions: 0,
        partitionRunwayMonths: runway,
        keysRecovered: 0,
        channelsAutoDisabled: 0,
        pricingModelsUpdated: 0,
        asyncTasksPolled: 0,
        asyncTasksRefunded: 0,
        alertsDelivered: 0,
        mailJobsSent: 0,
        usageMonitorFindings: 0,
      };
    }
    return jobs.runTick(Boolean(runOpts?.includePricingSync));
  }

  return {
    isLeader: () => leaderLock.isLeader(),
    status: () => metrics.status(leaderLock.isLeader()),
    metrics: () => metrics.formatPrometheus(leaderLock.isLeader()),
    runOnce,

    async start() {
      if (running) return;
      running = true;
      stopped = false;
      leaderLock.setStopped(false);

      const leader = await leaderLock.ensureLeadership();
      if (leader) {
        const initWork = lanes.maintenance
          .then(async () => {
            if (stopped) return;
            await jobs.runInitialMaintenance();
          })
          .catch((error: unknown) => reportJobFailure("maintenance", error));
        lanes.maintenance = initWork;
        await initWork;
      } else {
        metrics.setPartitionRunwayMonths(await getPartitionRunwayMonths(db).catch(() => 0));
      }
      if (stopped) return;

      for (const scheduled of jobs.buildScheduledJobs()) {
        scheduleLane(scheduled.lane, scheduled.intervalMs, scheduled.run);
      }
    },

    async stop() {
      stopped = true;
      running = false;
      leaderLock.setStopped(true);
      for (const timer of timers) clearInterval(timer);
      timers.length = 0;
      await Promise.all(Object.values(lanes));
      await leaderLock.awaitPendingCheck();
      await leaderLock.releaseLeadership();
      await flushSystemEvents(db);
      systemEventSpool?.close();
      jobs.close();
    },
  };
}
