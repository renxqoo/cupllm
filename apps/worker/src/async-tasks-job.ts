import {
  calibrateSucceededAsyncTask,
  reconcileAsyncTaskRefund,
  recordAsyncTaskPoll,
  type AsyncTaskPricing,
  type QuotaGuard,
  type SucceededAsyncTask,
} from "@gateway/billing";
import {
  reportSystemEvent,
  loadCompiledPricingPlan,
  type AsyncTaskOperation,
  type AsyncTaskRequestPricingContext,
  type AsyncTaskStatus,
  type ChannelRoutingPolicy,
} from "@gateway/db";
import { parseJsonField } from "@gateway/kernel";
import { openChannelUpstream, pollAsyncTask, type StoredChannelKey } from "@gateway/providers";
import { VertexTokens, createTransport, type EncryptionKeyring } from "@gateway/runtime";
import type { SQL } from "bun";
import { runBoundedConcurrent } from "./concurrency.ts";

const ASYNC_POLL_CONCURRENCY = 8;

const EMPTY_ASYNC_PRICING_PLAN: AsyncTaskPricing["plan"] = {
  pricingPlan: {
    cardsBySideModel: { CUSTOMER: new Map(), SUPPLIER: new Map() },
    wildcardCardsBySide: { CUSTOMER: [], SUPPLIER: [] },
    modifiersBySideModel: { CUSTOMER: new Map(), SUPPLIER: new Map() },
    wildcardModifiersBySide: { CUSTOMER: [], SUPPLIER: [] },
    fxByQuote: new Map(),
  },
  currencyDecimals: {},
  modelsByPublicId: { has: () => false },
};

export type AsyncTasksTransport = ReturnType<typeof createTransport>;

export type AsyncTasksJobOptions = {
  readonly quotaGuard: QuotaGuard | null;
  readonly keyring?: EncryptionKeyring | null | undefined;
  readonly transport?: AsyncTasksTransport | undefined;
  readonly vertexTokens?: VertexTokens | undefined;
  readonly allowPrivateUpstream?: boolean | undefined;
  readonly privateUpstreamCidrs?: readonly string[] | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly asyncTaskMaxAgeMs?: number | undefined;
  readonly pollBatchLimit?: number | undefined;
  readonly calibrateBatchLimit?: number | undefined;
  readonly refundBatchLimit?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
};

export type AsyncTasksJobSummary = {
  readonly tasksPolled: number;
  readonly tasksUpdated: number;
  readonly tasksTimedOut: number;
  readonly tasksCalibrated: number;
  readonly tasksRefunded: number;
  readonly refundedAtomsTotal: bigint;
  readonly tasksReconciled: number;
};

type ActiveTask = StoredChannelKey & {
  readonly id: string;
  readonly operation: AsyncTaskOperation;
  readonly status: AsyncTaskStatus;
  readonly upstream_task_id: string;
};

type CalibrationCandidate = SucceededAsyncTask & {
  readonly cost_multiplier_bps: number | null;
  readonly routing_policy: ChannelRoutingPolicy | string | null;
};

const DEFAULT_ASYNC_TASK_MAX_AGE_MS = 6 * 60 * 60 * 1000;

async function touchAsyncTaskUpdatedAt(db: SQL, taskId: string): Promise<void> {
  await db`
    UPDATE public.async_tasks
    SET updated_at = now()
    WHERE id = ${taskId}::uuid
      AND status IN ('QUEUED', 'PROCESSING')
  `;
}

async function pollActiveTasks(
  db: SQL,
  options: AsyncTasksJobOptions,
  keyring: EncryptionKeyring,
  batchLimit: number,
  timeoutMs: number,
  nowMs: () => number,
): Promise<{ tasksPolled: number; tasksUpdated: number }> {
  let tasksPolled = 0;
  let tasksUpdated = 0;
  const rows = await db<ActiveTask[]>`
    SELECT
      t.id, t.operation, t.status, t.channel_id, t.channel_key_id, t.upstream_task_id,
      c.provider_preset, c.base_url, c.routing_policy, k.encrypted_secret
    FROM public.async_tasks t
    JOIN public.channels c ON c.id = t.channel_id
    JOIN public.channel_keys k ON k.id = t.channel_key_id
    WHERE t.status IN ('QUEUED', 'PROCESSING')
      AND t.upstream_task_id IS NOT NULL
    ORDER BY t.updated_at ASC, t.id ASC
    LIMIT ${batchLimit}
  `;
  if (rows.length === 0) return { tasksPolled, tasksUpdated };
  const transport = options.transport ?? createTransport(16);
  const access = {
    transport,
    vertexTokens: options.vertexTokens ?? new VertexTokens(),
    allowPrivateUpstream: options.allowPrivateUpstream ?? false,
    privateUpstreamCidrs: options.privateUpstreamCidrs ?? [],
  };
  try {
    await runBoundedConcurrent(rows, ASYNC_POLL_CONCURRENCY, async (row) => {
      try {
        const upstream = openChannelUpstream(row, keyring);
        if (upstream) tasksPolled += 1;
        const task = { id: row.upstream_task_id, operation: row.operation };
        const polled = upstream && (await pollAsyncTask(access, upstream, task, timeoutMs));
        if (!polled || polled.outcome.status === row.status) {
          await touchAsyncTaskUpdatedAt(db, row.id);
          return;
        }
        const polledAt = new Date(nowMs()).toISOString();
        if (await recordAsyncTaskPoll(db, row.id, polled.outcome, polled.body, polledAt))
          tasksUpdated += 1;
      } catch (error) {
        reportSystemEvent(db, {
          service: "worker",
          code: "worker_job_failed",
          subject: row.id,
          error,
          detail: {
            stage: "async_task_poll",
            channel_id: row.channel_id,
            channel_key_id: row.channel_key_id,
            operation: row.operation,
          },
        });
      }
    });
  } finally {
    if (!options.transport) transport.close();
  }
  return { tasksPolled, tasksUpdated };
}

async function postponeCalibration(db: SQL, taskId: string): Promise<void> {
  await db`
    UPDATE public.async_tasks SET updated_at = now()
    WHERE id = ${taskId}::uuid AND status = 'SUCCEEDED'
      AND NOT (result_json ? 'billing_calibration')
  `;
}

export async function runAsyncTasksJob(
  db: SQL,
  options: AsyncTasksJobOptions,
): Promise<AsyncTasksJobSummary> {
  const nowFn = options.nowMs ?? (() => Date.now());
  const pollBatchLimit = Math.max(1, Math.min(200, Math.trunc(options.pollBatchLimit ?? 50)));
  const calibrateBatchLimit = Math.max(
    1,
    Math.min(200, Math.trunc(options.calibrateBatchLimit ?? 50)),
  );
  const refundBatchLimit = Math.max(1, Math.min(200, Math.trunc(options.refundBatchLimit ?? 100)));
  const pollTimeoutMs = Math.max(500, Math.trunc(options.pollTimeoutMs ?? 10_000));
  const asyncTaskMaxAgeMs = Math.max(
    1_000,
    Math.trunc(options.asyncTaskMaxAgeMs ?? DEFAULT_ASYNC_TASK_MAX_AGE_MS),
  );

  const polled = options.keyring
    ? await pollActiveTasks(db, options, options.keyring, pollBatchLimit, pollTimeoutMs, nowFn)
    : { tasksPolled: 0, tasksUpdated: 0 };
  const { tasksPolled } = polled;
  let { tasksUpdated } = polled;
  let tasksCalibrated = 0;

  const timeoutNowMs = nowFn();
  const timeoutCutoffIso = new Date(timeoutNowMs - asyncTaskMaxAgeMs).toISOString();
  const timeoutNowIso = new Date(timeoutNowMs).toISOString();
  const timedOutRows = await db<{ id: string }[]>`
    UPDATE public.async_tasks
    SET
      status = 'FAILED',
      failure_category = 'TIMEOUT',
      completed_at = COALESCE(completed_at, ${timeoutNowIso}::timestamptz),
      updated_at = now()
    WHERE id IN (
      SELECT id
      FROM public.async_tasks
      WHERE status IN ('QUEUED', 'PROCESSING')
        AND created_at < ${timeoutCutoffIso}::timestamptz
      ORDER BY created_at ASC, id ASC
      LIMIT ${refundBatchLimit}
    )
      AND status IN ('QUEUED', 'PROCESSING')
    RETURNING id
  `;
  const tasksTimedOut = timedOutRows.length;
  tasksUpdated += tasksTimedOut;

  const uncalibrated = await db<CalibrationCandidate[]>`
    SELECT
      t.id, t.organization_id, t.channel_id, t.channel_key_id, t.charge_id,
      t.model_public_id, t.operation, t.result_json, t.request_pricing_context,
      to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
      c.cost_multiplier_bps, c.routing_policy
    FROM public.async_tasks t
    LEFT JOIN public.channels c ON c.id = t.channel_id
    WHERE t.status = 'SUCCEEDED'
      AND t.charge_id IS NOT NULL
      AND t.result_json IS NOT NULL
      AND NOT (t.result_json ? 'billing_calibration')
    ORDER BY t.updated_at ASC, t.id ASC
    LIMIT ${calibrateBatchLimit}
  `;
  if (uncalibrated.length > 0) {
    const needsCompiledPlan = uncalibrated.some((task) => {
      const context = parseJsonField<AsyncTaskRequestPricingContext | null>(
        task.request_pricing_context,
        null,
      );
      return !context?.pricing;
    });
    const plan = needsCompiledPlan ? await loadCompiledPricingPlan(db) : EMPTY_ASYNC_PRICING_PLAN;
    for (const task of uncalibrated) {
      try {
        const calibrated = await calibrateSucceededAsyncTask(db, options.quotaGuard, task, {
          plan,
          channel: {
            costMultiplierBps: task.cost_multiplier_bps ?? 10_000,
            routingPolicy: parseJsonField<ChannelRoutingPolicy>(task.routing_policy, {}),
          },
          nowMs: nowFn(),
        });
        if (calibrated) tasksCalibrated += 1;
        else await postponeCalibration(db, task.id);
      } catch (error) {
        await postponeCalibration(db, task.id);
        reportSystemEvent(db, {
          service: "worker",
          code: "async_task_calibration_failed",
          subject: task.model_public_id,
          error,
          detail: { task_id: task.id },
        });
      }
    }
  }

  const pendingRefundRows = await db<{ id: string }[]>`
    SELECT id
    FROM public.async_tasks
    WHERE status IN ('FAILED', 'CANCELLED', 'SUCCEEDED')
      AND refund_eligibility = 'PENDING'
    ORDER BY updated_at ASC, id ASC
    LIMIT ${refundBatchLimit}
  `;

  const refundTaskIds = new Set<string>();
  for (const row of timedOutRows) refundTaskIds.add(row.id);
  for (const row of pendingRefundRows) refundTaskIds.add(row.id);

  let tasksRefunded = 0;
  let refundedAtomsTotal = 0n;
  let tasksReconciled = 0;

  for (const taskId of refundTaskIds) {
    try {
      const res = await reconcileAsyncTaskRefund(db, options.quotaGuard, taskId);
      if (res) {
        tasksReconciled += 1;
        if (res.refunded) {
          tasksRefunded += 1;
          refundedAtomsTotal += res.refundedAtoms;
        }
      }
    } catch (error) {
      reportSystemEvent(db, {
        service: "worker",
        code: "async_task_refund_failed",
        subject: taskId,
        error,
      });
    }
  }

  return {
    tasksPolled,
    tasksUpdated,
    tasksTimedOut,
    tasksCalibrated,
    tasksRefunded,
    refundedAtomsTotal,
    tasksReconciled,
  };
}
