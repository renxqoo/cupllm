import { positiveSeconds, type PreparedUpstreamRequest } from "@gateway/ai";
import type { Usage } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import { fastUuidV7 } from "@gateway/db";
import { classifyAsyncTaskPollResponse, extractUpstreamAsyncTaskId } from "@gateway/providers";
import {
  formatPublicAsyncTask,
  persistVideoAsyncTask,
  updateAsyncTaskChargeId,
  type GatewayAsyncTaskRecord,
} from "../../../async-tasks-store.ts";
import type { DispatchCandidate } from "../../../routing.ts";
import type { RequestAccounting } from "../../accounting.ts";
import type { GatewayDeps, RequestContext } from "../../types.ts";

export function videoDurationFields(
  rawUsage: Usage | undefined,
  rawJson: Record<string, unknown>,
  clientBody: Record<string, unknown>,
  isVideo: boolean,
): Partial<Usage> {
  if (!isVideo || rawUsage?.video_seconds !== undefined) return {};
  const sec =
    positiveSeconds(rawJson, "seconds") ??
    positiveSeconds(clientBody, "seconds") ??
    positiveSeconds(clientBody, "duration");
  if (sec === undefined) return {};
  const ms = Math.round(Number(sec) * 1000);
  return {
    video_seconds: sec,
    ...(Number.isSafeInteger(ms) && ms > 0 ? { video_ms: String(ms) } : {}),
  };
}

export async function prepareVideoAsyncTask(input: {
  readonly deps: GatewayDeps;
  readonly ctx: RequestContext;
  readonly accounting: RequestAccounting;
  readonly candidate: DispatchCandidate;
  readonly prepared: PreparedUpstreamRequest;
  readonly rawJson: Record<string, unknown>;
  readonly latencyMs: number;
}): Promise<{
  readonly persistedTask: GatewayAsyncTaskRecord | null;
  readonly plannedChargeId: string | undefined;
  readonly taskResponseId: string | null;
}> {
  const { deps, ctx, accounting, candidate, prepared, rawJson, latencyMs } = input;
  const upstreamVideoTaskId = extractUpstreamAsyncTaskId(rawJson, prepared.resolvedProvider.config);
  if (upstreamVideoTaskId === null) {
    return { persistedTask: null, plannedChargeId: undefined, taskResponseId: null };
  }
  const videoTaskUuid = fastUuidV7();
  const plannedChargeId = fastUuidV7();
  try {
    const persistedTask = await persistVideoAsyncTask(deps.db, {
      taskUuid: videoTaskUuid,
      requestId: ctx.requestId,
      chargeId: plannedChargeId,
      organizationId: ctx.apiKey.organizationId,
      apiKeyId: ctx.apiKey.id,
      channelId: candidate.route.channelId,
      channelKeyId: candidate.channelKey.id,
      modelPublicId: candidate.model.publicId,
      upstreamTaskId: upstreamVideoTaskId,
      outcome: classifyAsyncTaskPollResponse(rawJson, prepared.resolvedProvider.config) ?? {
        status: "QUEUED",
      },
      resultJson: rawJson,
      requestPricingContext: accounting.requestPricingContext(candidate),
      nowIso: new Date(deps.nowMs()).toISOString(),
    });
    return {
      persistedTask,
      plannedChargeId,
      taskResponseId: `task_${videoTaskUuid}`,
    };
  } catch {
    await accounting.releaseOnFailure({
      candidate,
      latencyMs,
      errorCode: "async_task_persist_failed",
    });
    throw new GatewayError(503, "async_task_persist_failed", "Failed to persist async task");
  }
}

export async function finalizeVideoAsyncTask(
  deps: GatewayDeps,
  persistedTask: GatewayAsyncTaskRecord,
  settledChargeId: string | null,
): Promise<Record<string, unknown>> {
  let task = persistedTask;
  if (settledChargeId && settledChargeId !== task.charge_id) {
    await updateAsyncTaskChargeId(deps.db, task.id, settledChargeId).catch(() => undefined);
    task = { ...task, charge_id: settledChargeId };
  }
  return formatPublicAsyncTask(task) as unknown as Record<string, unknown>;
}
