import type { PricingSyncSource } from "@gateway/providers";
import {
  parseBool,
  parseCidrList,
  parseEncryptionKeyring,
  parseIntInRange,
  resolveAlertSigningSecret,
  type EncryptionKeyring,
} from "@gateway/runtime";

export type WorkerConfig = {
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly redisKeyPrefix: string;
  readonly port: number;
  readonly host: string;
  readonly encryptionKeyring: EncryptionKeyring | null;
  readonly dbMaxConnections: number;
  readonly leaderLockKey: number;
  readonly orphanSweepIntervalMs: number;
  readonly reconcileIntervalMs: number;
  readonly rollupIntervalMs: number;
  readonly billingMaintenanceIntervalMs: number;
  readonly channelHealthIntervalMs: number;
  readonly asyncTasksIntervalMs: number;
  readonly alertsIntervalMs: number;
  readonly usageMonitorIntervalMs: number;
  readonly requestLogRetentionDays: number;
  readonly pricingSyncIntervalMs: number;
  readonly pricingSyncSource: PricingSyncSource | undefined;
  readonly pricingSyncUrl: string | undefined;
  readonly pricingSyncMarkupBps: number;
  readonly partitionRunwayTargetMonths: number;
  readonly alertWebhookUrl: string | undefined;
  readonly alertSigningSecret: string;
  readonly allowPrivateWebhooks: boolean;
  readonly allowPrivateUpstream: boolean;
  readonly privateUpstreamCidrs: readonly string[];
};

function parsePricingSource(raw: string | undefined): PricingSyncSource | undefined {
  if (!raw || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "openrouter" || normalized === "litellm") return normalized;
  throw new TypeError(`Invalid WORKER_PRICING_SYNC_SOURCE: ${raw}`);
}

export function loadWorkerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WorkerConfig {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  const redisUrl = env.REDIS_URL?.trim();
  if (!redisUrl) throw new Error("REDIS_URL is required");
  const rawKeys = env.ENCRYPTION_KEYS?.trim();
  const portRaw = env.WORKER_HEALTH_PORT ?? env.PORT;
  const hostRaw = env.WORKER_HEALTH_HOST?.trim() || env.HOST?.trim();
  const portVarName = env.WORKER_HEALTH_PORT !== undefined ? "WORKER_HEALTH_PORT" : "PORT";

  return {
    databaseUrl,
    redisUrl,
    redisKeyPrefix: env.REDIS_KEY_PREFIX?.trim() || "stg",
    port: parseIntInRange(portRaw, 8082, 0, 65535, portVarName),
    host: hostRaw || "0.0.0.0",
    encryptionKeyring: rawKeys ? parseEncryptionKeyring(rawKeys) : null,
    dbMaxConnections: parseIntInRange(env.WORKER_DB_MAX, 8, 3, 16, "WORKER_DB_MAX"),
    leaderLockKey: parseIntInRange(
      env.WORKER_LEADER_LOCK_KEY,
      88421001,
      1,
      2_147_483_647,
      "WORKER_LEADER_LOCK_KEY",
    ),
    orphanSweepIntervalMs: parseIntInRange(
      env.WORKER_ORPHAN_SWEEP_MS,
      30_000,
      500,
      300_000,
      "WORKER_ORPHAN_SWEEP_MS",
    ),
    reconcileIntervalMs: parseIntInRange(
      env.WORKER_RECONCILE_MS,
      60_000,
      1_000,
      600_000,
      "WORKER_RECONCILE_MS",
    ),
    rollupIntervalMs: parseIntInRange(env.WORKER_ROLLUP_MS, 1_000, 100, 60_000, "WORKER_ROLLUP_MS"),
    billingMaintenanceIntervalMs: parseIntInRange(
      env.WORKER_BILLING_MAINTENANCE_MS,
      60_000,
      1_000,
      3_600_000,
      "WORKER_BILLING_MAINTENANCE_MS",
    ),
    channelHealthIntervalMs: parseIntInRange(
      env.WORKER_CHANNEL_HEALTH_MS,
      30_000,
      1_000,
      300_000,
      "WORKER_CHANNEL_HEALTH_MS",
    ),
    asyncTasksIntervalMs: parseIntInRange(
      env.WORKER_ASYNC_TASKS_MS,
      10_000,
      500,
      300_000,
      "WORKER_ASYNC_TASKS_MS",
    ),
    alertsIntervalMs: parseIntInRange(
      env.WORKER_ALERTS_MS,
      30_000,
      500,
      300_000,
      "WORKER_ALERTS_MS",
    ),
    usageMonitorIntervalMs: parseIntInRange(
      env.WORKER_USAGE_MONITOR_MS,
      60_000,
      500,
      3_600_000,
      "WORKER_USAGE_MONITOR_MS",
    ),
    requestLogRetentionDays: parseIntInRange(
      env.WORKER_REQUEST_LOG_RETENTION_DAYS,
      30,
      1,
      3650,
      "WORKER_REQUEST_LOG_RETENTION_DAYS",
    ),
    pricingSyncIntervalMs: parseIntInRange(
      env.WORKER_PRICING_SYNC_MS,
      0,
      0,
      86_400_000,
      "WORKER_PRICING_SYNC_MS",
    ),
    pricingSyncSource: parsePricingSource(env.WORKER_PRICING_SYNC_SOURCE),
    pricingSyncUrl: env.WORKER_PRICING_SYNC_URL?.trim() || undefined,
    pricingSyncMarkupBps: parseIntInRange(
      env.WORKER_PRICING_SYNC_MARKUP_BPS,
      0,
      0,
      1_000_000,
      "WORKER_PRICING_SYNC_MARKUP_BPS",
    ),
    partitionRunwayTargetMonths: parseIntInRange(
      env.WORKER_PARTITION_RUNWAY_MONTHS,
      3,
      1,
      12,
      "WORKER_PARTITION_RUNWAY_MONTHS",
    ),
    alertWebhookUrl: env.ALERT_WEBHOOK_URL?.trim() || undefined,
    alertSigningSecret: resolveAlertSigningSecret(env),
    allowPrivateWebhooks: parseBool(env.ALLOW_PRIVATE_WEBHOOKS, false),
    allowPrivateUpstream: parseBool(env.ALLOW_PRIVATE_UPSTREAM, false),
    privateUpstreamCidrs: parseCidrList(env.PRIVATE_UPSTREAM_CIDRS),
  };
}
