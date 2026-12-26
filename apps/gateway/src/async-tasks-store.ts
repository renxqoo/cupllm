import { readJsonObject } from "@gateway/db";
import type { AsyncTaskPollOutcome, AsyncTaskRecord } from "@gateway/billing";
import { customerAsyncTaskResult } from "@gateway/contracts";
import type {
  AsyncTaskRefundEligibility,
  AsyncTaskRequestPricingContext,
  AsyncTaskStatus,
} from "@gateway/db";
import { parseJsonField } from "@gateway/kernel";
import type { SQL } from "bun";

export type GatewayAsyncTaskRecord = AsyncTaskRecord & {
  readonly request_pricing_context: AsyncTaskRequestPricingContext | null;
};

export type RawAsyncTaskRow = Omit<
  GatewayAsyncTaskRecord,
  "result_json" | "request_pricing_context"
> & {
  result_json: Record<string, unknown> | string | null;
  request_pricing_context: AsyncTaskRequestPricingContext | string | null;
};

export function asyncTaskColumns(db: SQL) {
  return db`
  id, request_id, charge_id, organization_id, api_key_id,
  channel_id, channel_key_id, model_public_id, operation,
  upstream_task_id, status, user_cancelled, upstream_billed,
  failure_category, refund_eligibility, refund_tx_id, result_json,
  request_pricing_context,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
  to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS completed_at
`;
}

export function normalizeAsyncTaskRecord(row: RawAsyncTaskRow): GatewayAsyncTaskRecord {
  const resultJson = readJsonObject(row.result_json);
  return {
    ...row,
    result_json: resultJson,
    request_pricing_context: parseJsonField<AsyncTaskRequestPricingContext | null>(
      row.request_pricing_context,
      null,
    ),
  };
}

export type PublicAsyncTaskView = {
  readonly id: string;
  readonly object: "video.task";
  readonly request_id: string;
  readonly charge_id: string | null;
  readonly model: string;
  readonly operation: AsyncTaskRecord["operation"];
  readonly status: AsyncTaskStatus;
  readonly user_cancelled: boolean;
  readonly upstream_billed: boolean;
  readonly failure_category: AsyncTaskRecord["failure_category"];
  readonly refund_eligibility: AsyncTaskRefundEligibility;
  readonly refund_tx_id: string | null;
  readonly result: unknown;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
};

export function formatPublicAsyncTask(task: AsyncTaskRecord): PublicAsyncTaskView {
  return {
    id: `task_${task.id}`,
    object: "video.task",
    request_id: task.request_id,
    charge_id: task.charge_id,
    model: task.model_public_id,
    operation: task.operation,
    status: task.status,
    user_cancelled: task.user_cancelled,
    upstream_billed: task.upstream_billed,
    failure_category: task.failure_category,
    refund_eligibility: task.refund_eligibility,
    refund_tx_id: task.refund_tx_id,
    result: customerAsyncTaskResult(task.status, task.result_json),
    created_at: task.created_at,
    updated_at: task.updated_at,
    completed_at: task.completed_at,
  };
}

export async function updateAsyncTaskChargeId(
  db: SQL,
  taskId: string,
  chargeId: string,
): Promise<void> {
  await db`
    UPDATE public.async_tasks
    SET charge_id = ${chargeId}::uuid, updated_at = now()
    WHERE id = ${taskId}::uuid
  `;
}

export async function persistVideoAsyncTask(
  db: SQL,
  input: {
    readonly taskUuid: string;
    readonly requestId: string;
    readonly chargeId: string | null;
    readonly organizationId: string;
    readonly apiKeyId: string | null;
    readonly channelId: string | null;
    readonly channelKeyId: string | null;
    readonly modelPublicId: string;
    readonly upstreamTaskId: string;
    readonly outcome: AsyncTaskPollOutcome;
    readonly resultJson: Record<string, unknown>;
    readonly requestPricingContext: AsyncTaskRequestPricingContext;
    readonly nowIso: string;
  },
): Promise<GatewayAsyncTaskRecord> {
  const { status } = input.outcome;
  const failure = input.outcome.status === "FAILED" ? input.outcome : null;
  const isTerminal = status !== "QUEUED" && status !== "PROCESSING";
  const refundEligibility: AsyncTaskRefundEligibility =
    status === "SUCCEEDED" ? "NOT_APPLICABLE" : "PENDING";
  const completedAt = isTerminal ? input.nowIso : null;
  const [row] = await db<RawAsyncTaskRow[]>`
    INSERT INTO public.async_tasks (
      id, request_id, charge_id, organization_id, api_key_id,
      channel_id, channel_key_id, model_public_id, operation,
      upstream_task_id, status, failure_category, upstream_billed, refund_eligibility, result_json,
      request_pricing_context, completed_at
    ) VALUES (
      ${input.taskUuid}::uuid,
      ${input.requestId}::uuid,
      ${input.chargeId}::uuid,
      ${input.organizationId}::uuid,
      ${input.apiKeyId}::uuid,
      ${input.channelId}::uuid,
      ${input.channelKeyId}::uuid,
      ${input.modelPublicId},
      'videos',
      ${input.upstreamTaskId},
      ${status},
      ${failure?.failureCategory ?? null},
      ${failure?.upstreamBilled ?? false},
      ${refundEligibility},
      ${db.json(input.resultJson)},
      ${db.json(input.requestPricingContext)},
      ${completedAt}::timestamptz
    )
    ON CONFLICT (request_id) DO UPDATE
      SET updated_at = public.async_tasks.updated_at
    RETURNING ${asyncTaskColumns(db)}
  `;
  if (!row) {
    throw new Error("Failed to persist async task row");
  }
  return normalizeAsyncTaskRecord(row);
}
