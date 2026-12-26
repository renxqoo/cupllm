import type { AsyncTaskFailureCategory } from "@gateway/db";
import type { SQL } from "bun";

export type AsyncTaskPollOutcome =
  | { readonly status: "QUEUED" | "PROCESSING" | "SUCCEEDED" | "CANCELLED" }
  | {
      readonly status: "FAILED";
      readonly failureCategory: AsyncTaskFailureCategory;
      readonly upstreamBilled: boolean;
    };

export async function recordAsyncTaskPoll(
  db: SQL,
  taskId: string,
  outcome: AsyncTaskPollOutcome,
  body: Record<string, unknown>,
  polledAt: string,
): Promise<boolean> {
  const { status } = outcome;
  const failure = status === "FAILED" ? outcome : null;
  const completedAt = status === "QUEUED" || status === "PROCESSING" ? null : polledAt;
  const updated = await db<{ id: string }[]>`
    UPDATE public.async_tasks
    SET
      status = ${status},
      result_json = ${db.json(body)},
      upstream_billed = COALESCE(${failure?.upstreamBilled ?? null}::boolean, upstream_billed),
      failure_category = CASE
        WHEN ${status}::text = 'CANCELLED' AND user_cancelled THEN 'USER_CANCELLED'
        ELSE COALESCE(${failure?.failureCategory ?? null}::text, failure_category)
      END,
      refund_eligibility = CASE
        WHEN ${status}::text = 'SUCCEEDED' THEN 'NOT_APPLICABLE'
        WHEN ${status}::text = 'CANCELLED' AND user_cancelled THEN 'DENIED_USER_CANCELLED'
        ELSE refund_eligibility
      END,
      completed_at = COALESCE(completed_at, ${completedAt}::timestamptz),
      updated_at = now()
    WHERE id = ${taskId}::uuid
      AND status IN ('QUEUED', 'PROCESSING')
    RETURNING id
  `;
  return updated.length > 0;
}
