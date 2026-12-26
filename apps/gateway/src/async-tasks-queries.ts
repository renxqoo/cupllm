import type { AsyncTaskStatus } from "@gateway/db";
import type { SQL } from "bun";
import { visibleToKey, type AuthenticatedApiKey } from "./auth.ts";
import {
  normalizeAsyncTaskRecord,
  asyncTaskColumns,
  type RawAsyncTaskRow,
  type GatewayAsyncTaskRecord,
} from "./async-tasks-store.ts";

export async function loadAsyncTaskById(
  db: SQL,
  taskId: string,
): Promise<GatewayAsyncTaskRecord | null> {
  const [row] = await db<RawAsyncTaskRow[]>`
    SELECT ${asyncTaskColumns(db)}
    FROM public.async_tasks
    WHERE id = ${taskId}::uuid
    LIMIT 1
  `;
  return row ? normalizeAsyncTaskRecord(row) : null;
}

export async function findVideoTaskForKey(
  db: SQL,
  taskUuid: string,
  apiKey: AuthenticatedApiKey,
): Promise<GatewayAsyncTaskRecord | null> {
  const rows = await db<RawAsyncTaskRow[]>`
    SELECT ${asyncTaskColumns(db)}
    FROM public.async_tasks
    WHERE id = ${taskUuid}::uuid
      AND organization_id = ${apiKey.organizationId}::uuid
      AND operation = 'videos'
      AND ${visibleToKey(db, apiKey)}
    LIMIT 1
  `;
  return rows[0] ? normalizeAsyncTaskRecord(rows[0]) : null;
}

export async function listVideoTasksForKey(input: {
  readonly db: SQL;
  readonly apiKey: AuthenticatedApiKey;
  readonly statusFilter: AsyncTaskStatus | null;
  readonly modelFilter: string | null;
  readonly limit: number;
  readonly offset: number;
}): Promise<{ readonly items: GatewayAsyncTaskRecord[]; readonly total: number }> {
  const { db, apiKey, statusFilter, modelFilter, limit, offset } = input;
  const allowedModelsArr =
    apiKey.allowedModels !== null ? db.array([...apiKey.allowedModels], "TEXT") : null;
  const matching = db`
    organization_id = ${apiKey.organizationId}::uuid
      AND operation = 'videos'
      AND ${visibleToKey(db, apiKey)}
      AND (${statusFilter}::text IS NULL OR status = ${statusFilter})
      AND (${modelFilter}::text IS NULL OR model_public_id = ${modelFilter})
      AND (${allowedModelsArr}::text[] IS NULL OR model_public_id = ANY(${allowedModelsArr}::text[]))
  `;
  const [rows, countRows] = await Promise.all([
    db<RawAsyncTaskRow[]>`
      SELECT ${asyncTaskColumns(db)}
      FROM public.async_tasks
      WHERE ${matching}
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit}
      OFFSET ${offset}
    `,
    db<{ total: string }[]>`
      SELECT count(*)::text AS total FROM public.async_tasks WHERE ${matching}
    `,
  ]);
  return {
    items: rows.map((row) => normalizeAsyncTaskRecord(row)),
    total: Number(countRows[0]?.total ?? "0"),
  };
}

export async function markVideoTaskUserCancelled(
  db: SQL,
  taskId: string,
  organizationId: string,
  nowIso: string,
): Promise<GatewayAsyncTaskRecord | null> {
  const [updated] = await db<RawAsyncTaskRow[]>`
    UPDATE public.async_tasks
    SET
      user_cancelled = true,
      status = 'CANCELLED',
      failure_category = 'USER_CANCELLED',
      refund_eligibility = 'DENIED_USER_CANCELLED',
      completed_at = COALESCE(completed_at, ${nowIso}::timestamptz),
      updated_at = now()
    WHERE id = ${taskId}::uuid
      AND organization_id = ${organizationId}::uuid
      AND operation = 'videos'
      AND status IN ('QUEUED', 'PROCESSING')
    RETURNING ${asyncTaskColumns(db)}
  `;
  return updated ? normalizeAsyncTaskRecord(updated) : null;
}
