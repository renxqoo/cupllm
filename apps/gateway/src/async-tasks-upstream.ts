import { reportSystemEvent } from "@gateway/db";
import {
  calibrateSucceededAsyncTask,
  recordAsyncTaskPoll,
  reconcileAsyncTaskRefund,
} from "@gateway/billing";
import { pollAsyncTask, sendAsyncTaskRequest, type ChannelUpstream } from "@gateway/providers";
import { loadAsyncTaskById } from "./async-tasks-queries.ts";
import type { GatewayAsyncTaskRecord } from "./async-tasks-store.ts";
import { resolveChannelUpstream, upstreamAccess } from "./channel-upstream.ts";
import type { GatewayDeps } from "./inference/types.ts";

const MIN_POLL_COOLDOWN_MS = 2_000;
const MAX_TRACKED_POLL_TIMESTAMPS = 4_096;
const POLL_TIMEOUT_MS = 15_000;
const CANCEL_TIMEOUT_MS = 5_000;

async function resolveTask(deps: GatewayDeps, record: GatewayAsyncTaskRecord) {
  const { channel_id: channelId, channel_key_id: keyId, upstream_task_id: id } = record;
  if (!channelId || !keyId || !id) return null;
  const upstream: ChannelUpstream | null = await resolveChannelUpstream(deps, channelId, keyId);
  return upstream && { upstream, task: { id, operation: record.operation } };
}

export async function calibrateTask(
  deps: GatewayDeps,
  task: GatewayAsyncTaskRecord,
): Promise<GatewayAsyncTaskRecord> {
  const plan = deps.snapshotStore.get();
  try {
    await calibrateSucceededAsyncTask(deps.db, deps.quotaGuard, task, {
      plan,
      channel: plan.channelsById.get(task.channel_id ?? ""),
      nowMs: deps.nowMs(),
    });
  } catch (error) {
    reportSystemEvent(deps.db, {
      service: "gateway",
      code: "async_task_calibration_failed",
      subject: task.model_public_id,
      error,
      detail: { task_id: task.id },
    });
  }
  return (await loadAsyncTaskById(deps.db, task.id)) ?? task;
}

async function pollTask(
  deps: GatewayDeps,
  record: GatewayAsyncTaskRecord,
): Promise<GatewayAsyncTaskRecord> {
  const target = await resolveTask(deps, record);
  if (!target) return record;
  const timeoutMs = Math.min(deps.config.connectTimeoutMs, POLL_TIMEOUT_MS);
  const polled = await pollAsyncTask(upstreamAccess(deps), target.upstream, target.task, timeoutMs);
  if (!polled) return record;
  const { outcome, body } = polled;
  const polledAt = new Date(deps.nowMs()).toISOString();
  const recorded = await recordAsyncTaskPoll(deps.db, record.id, outcome, body, polledAt);
  if (outcome.status === "FAILED")
    await reconcileAsyncTaskRefund(deps.db, deps.quotaGuard, record.id);
  const current = (await loadAsyncTaskById(deps.db, record.id)) ?? record;
  return recorded && current.status === "SUCCEEDED" ? calibrateTask(deps, current) : current;
}

export function createAsyncTaskPoller(deps: GatewayDeps, minCooldownMs = MIN_POLL_COOLDOWN_MS) {
  const inFlight = new Map<string, Promise<GatewayAsyncTaskRecord>>();
  const lastPollAtMs = new Map<string, number>();

  function recordPollTimestamp(taskId: string, tsMs: number): void {
    if (lastPollAtMs.has(taskId)) {
      lastPollAtMs.delete(taskId);
    } else if (lastPollAtMs.size >= MAX_TRACKED_POLL_TIMESTAMPS) {
      const oldest = lastPollAtMs.keys().next().value;
      if (oldest !== undefined) lastPollAtMs.delete(oldest);
    }
    lastPollAtMs.set(taskId, tsMs);
  }

  return {
    poll(task: GatewayAsyncTaskRecord): Promise<GatewayAsyncTaskRecord> {
      if (task.status !== "QUEUED" && task.status !== "PROCESSING") {
        lastPollAtMs.delete(task.id);
        return Promise.resolve(task);
      }
      const pending = inFlight.get(task.id);
      if (pending) return pending;

      const prevPollMs = lastPollAtMs.get(task.id);
      if (prevPollMs !== undefined && deps.nowMs() - prevPollMs < minCooldownMs) {
        return Promise.resolve(task);
      }

      const work = pollTask(deps, task)
        .then((result) => {
          if (result.status === "QUEUED" || result.status === "PROCESSING") {
            recordPollTimestamp(task.id, deps.nowMs());
          } else {
            lastPollAtMs.delete(task.id);
          }
          return result;
        })
        .finally(() => {
          if (inFlight.get(task.id) === work) {
            inFlight.delete(task.id);
          }
        });
      inFlight.set(task.id, work);
      return work;
    },
  };
}

export async function sendBestEffortUpstreamCancel(
  deps: GatewayDeps,
  record: GatewayAsyncTaskRecord,
): Promise<void> {
  const target = await resolveTask(deps, record);
  if (!target) return;
  const timeoutMs = Math.min(deps.config.connectTimeoutMs, CANCEL_TIMEOUT_MS);
  await sendAsyncTaskRequest(
    upstreamAccess(deps),
    target.upstream,
    target.task,
    "cancel",
    timeoutMs,
  ).catch(() => undefined);
}
