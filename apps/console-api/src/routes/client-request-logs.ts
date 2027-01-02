import { GatewayError, type InferenceLogAttemptContract } from "@gateway/contracts";
import type { Hono } from "hono";
import { z } from "zod";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import {
  assertDateBounds,
  parseJsonField,
  parseQuery,
  requireUuid,
  sliceCursorPage,
  TS_ISO_FMT,
  TS_ISO_US_FMT,
} from "../http.ts";
import { requireClientAuth, requireOrgRole } from "../middleware/org-guard.ts";

const clientRequestLogsQuerySchema = z
  .object({
    api_key_id: z.uuid().optional(),
    model: z.string().trim().min(1).max(150).optional(),
    model_public_id: z.string().trim().min(1).max(150).optional(),
    operation: z.string().trim().min(1).max(64).optional(),
    status: z.coerce.number().int().min(100).max(599).optional(),
    http_status: z.coerce.number().int().min(100).max(599).optional(),
    error_code: z.string().trim().min(1).max(128).optional(),
    request_id: z.uuid().optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    before_started_at: z.iso.datetime({ offset: true }).optional(),
    before_id: z.uuid().optional(),
    before_request_id: z.uuid().optional(),
  })
  .strict()
  .refine(
    (q) =>
      (q.before_started_at === undefined) === ((q.before_id ?? q.before_request_id) === undefined),
    {
      message: "before_started_at and before_id must be provided together",
    },
  );

type RawClientRequestLogRow = {
  request_id: string;
  started_at: string;
  charge_id: string | null;
  organization_id: string;
  api_key_id: string | null;
  operation: string;
  model_public_id: string;
  http_status: number;
  duration_ms: number;
  ttft_ms: number | null;
  error_code: string | null;
  error_message: string | null;
  response_id: string | null;
  app_referer: string | null;
  app_title: string | null;
  tags: string[] | null;
  attempts: InferenceLogAttemptContract[] | string;
  cursor_ts?: string | undefined;
};

function sanitizeClientAttempts(raw: InferenceLogAttemptContract[] | string) {
  const attempts = parseJsonField<InferenceLogAttemptContract[]>(raw, []);
  return attempts.map((attempt, idx) => ({
    attempt: idx + 1,
    status: attempt.status,
    latency_ms: attempt.latency_ms,
    ttft_ms: attempt.ttft_ms ?? null,
    retry_kind: attempt.retry_kind ?? null,
    error_code: attempt.error_code ?? null,
  }));
}

function mapClientRequestLog(row: RawClientRequestLogRow) {
  return {
    request_id: row.request_id,
    started_at: row.started_at,
    charge_id: row.charge_id,
    organization_id: row.organization_id,
    api_key_id: row.api_key_id,
    operation: row.operation,
    model_public_id: row.model_public_id,
    http_status: row.http_status,
    duration_ms: row.duration_ms,
    ttft_ms: row.ttft_ms,
    error_code: row.error_code,
    error_message: row.error_message,
    response_id: row.response_id,
    app_referer: row.app_referer,
    app_title: row.app_title,
    tags: Array.isArray(row.tags) ? row.tags : [],
    attempts: sanitizeClientAttempts(row.attempts),
  };
}

export function registerClientRequestLogRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  app.get("/api/v1/orgs/:orgId/request-logs", requireClientAuth, async (c) => {
    const auth = c.get("auth")!;
    const orgId = requireUuid(c.req.param("orgId"), "orgId");
    const actor = await requireOrgRole(c, deps.db, orgId, auth.user.id);
    const memberFilter = actor.role === "MEMBER" ? auth.user.id : null;
    const query = parseQuery(c, clientRequestLogsQuerySchema);
    if (query.from && query.to) {
      assertDateBounds(query.from, query.to, 93);
    }

    const modelFilter = query.model ?? query.model_public_id ?? null;
    const statusFilter = query.status ?? query.http_status ?? null;
    const beforeId = query.before_id ?? query.before_request_id ?? null;

    const rows = await deps.db<RawClientRequestLogRow[]>`
      SELECT
        request_id,
        to_char(started_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS started_at,
        to_char(started_at AT TIME ZONE 'UTC', ${TS_ISO_US_FMT}) AS cursor_ts,
        charge_id,
        organization_id,
        api_key_id,
        operation,
        model_public_id,
        http_status,
        duration_ms,
        ttft_ms,
        error_code,
        error_message,
        response_id,
        app_referer,
        app_title,
        tags,
        attempts
      FROM public.inference_request_logs
      WHERE organization_id = ${orgId}::uuid
        AND (
          ${memberFilter}::uuid IS NULL
          OR api_key_id IN (
            SELECT id
            FROM public.api_keys
            WHERE organization_id = ${orgId}::uuid
              AND member_user_id = ${memberFilter}::uuid
          )
        )
        AND (${query.api_key_id ?? null}::uuid IS NULL OR api_key_id = ${query.api_key_id ?? null}::uuid)
        AND (${modelFilter}::text IS NULL OR model_public_id = ${modelFilter}::text)
        AND (${query.operation ?? null}::text IS NULL OR operation = ${query.operation ?? null}::text)
        AND (${statusFilter}::integer IS NULL OR http_status = ${statusFilter}::integer)
        AND (${query.error_code ?? null}::text IS NULL OR error_code = ${query.error_code ?? null}::text)
        AND (${query.request_id ?? null}::uuid IS NULL OR request_id = ${query.request_id ?? null}::uuid)
        AND (${query.from ?? null}::timestamptz IS NULL OR started_at >= ${query.from ?? null}::timestamptz)
        AND (${query.to ?? null}::timestamptz IS NULL OR started_at <= ${query.to ?? null}::timestamptz)
        AND (
          ${query.before_started_at ?? null}::timestamptz IS NULL
          OR (started_at, request_id) < (${query.before_started_at ?? null}::timestamptz, ${beforeId}::uuid)
        )
      ORDER BY started_at DESC, request_id DESC
      LIMIT ${query.limit + 1}
    `;

    const page = sliceCursorPage(
      rows,
      query.limit,
      (lastRaw) => ({
        before_started_at: lastRaw.cursor_ts ?? lastRaw.started_at,
        before_id: lastRaw.request_id,
        before_request_id: lastRaw.request_id,
      }),
      mapClientRequestLog,
    );
    return c.json({ items: page.items, next_cursor: page.nextCursor });
  });

  app.get("/api/v1/orgs/:orgId/request-logs/:requestId", requireClientAuth, async (c) => {
    const auth = c.get("auth")!;
    const orgId = requireUuid(c.req.param("orgId"), "orgId");
    const requestId = requireUuid(c.req.param("requestId"), "requestId");
    const actor = await requireOrgRole(c, deps.db, orgId, auth.user.id);
    const memberFilter = actor.role === "MEMBER" ? auth.user.id : null;

    const [logRow] = await deps.db<RawClientRequestLogRow[]>`
      SELECT
        request_id,
        to_char(started_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS started_at,
        charge_id,
        organization_id,
        api_key_id,
        operation,
        model_public_id,
        http_status,
        duration_ms,
        ttft_ms,
        error_code,
        error_message,
        response_id,
        app_referer,
        app_title,
        tags,
        attempts
      FROM public.inference_request_logs
      WHERE organization_id = ${orgId}::uuid
        AND request_id = ${requestId}::uuid
        AND (
          ${memberFilter}::uuid IS NULL
          OR api_key_id IN (
            SELECT id
            FROM public.api_keys
            WHERE organization_id = ${orgId}::uuid
              AND member_user_id = ${memberFilter}::uuid
          )
        )
      ORDER BY started_at DESC
      LIMIT 1
    `;
    if (!logRow) {
      throw new GatewayError(404, "request_log_not_found", "Request log not found");
    }

    type DetailChargeRow = {
      id: string;
      request_id: string;
      created_at: string;
      model_id: string;
      operation: string;
      status: string;
      input_tokens: string;
      output_tokens: string;
      cache_read_tokens: string;
      cache_write_5m_tokens: string;
      cache_write_1h_tokens: string;
      cache_write_12h_tokens: string;
      reasoning_tokens: string;
      media_units: string;
      customer_currency: string;
      customer_cost_atoms: string;
      refunded_atoms: string;
      latency_ms: number;
      ttft_ms: number | null;
      error_code: string | null;
    };

    const startedMs = Date.parse(logRow.started_at);
    let chargeRow: DetailChargeRow | undefined;
    if (Number.isFinite(startedMs)) {
      const [pruned] = await deps.db<DetailChargeRow[]>`
        SELECT
          id,
          request_id,
          to_char(created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at,
          model_id,
          operation,
          status,
          input_tokens::text,
          output_tokens::text,
          cache_read_tokens::text,
          cache_write_5m_tokens::text,
          cache_write_1h_tokens::text,
          cache_write_12h_tokens::text,
          reasoning_tokens::text,
          media_units::text,
          customer_currency,
          customer_cost_atoms::text,
          refunded_atoms::text,
          latency_ms,
          ttft_ms,
          error_code
        FROM public.usage_charges
        WHERE organization_id = ${orgId}::uuid
          AND created_at >= ${new Date(startedMs - 3_600_000).toISOString()}::timestamptz
          AND created_at <= ${new Date(
            startedMs + Math.max(24 * 3_600_000, Math.max(0, logRow.duration_ms || 0) + 3_600_000),
          ).toISOString()}::timestamptz
          AND ((${logRow.charge_id}::uuid IS NOT NULL AND id = ${logRow.charge_id}::uuid) OR request_id = ${requestId}::uuid)
        ORDER BY created_at DESC
        LIMIT 1
      `;
      chargeRow = pruned;
    }
    if (!chargeRow) {
      const [fallback] = await deps.db<DetailChargeRow[]>`
        SELECT
          id,
          request_id,
          to_char(created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at,
          model_id,
          operation,
          status,
          input_tokens::text,
          output_tokens::text,
          cache_read_tokens::text,
          cache_write_5m_tokens::text,
          cache_write_1h_tokens::text,
          cache_write_12h_tokens::text,
          reasoning_tokens::text,
          media_units::text,
          customer_currency,
          customer_cost_atoms::text,
          refunded_atoms::text,
          latency_ms,
          ttft_ms,
          error_code
        FROM public.usage_charges
        WHERE organization_id = ${orgId}::uuid
          AND ((${logRow.charge_id}::uuid IS NOT NULL AND id = ${logRow.charge_id}::uuid) OR request_id = ${requestId}::uuid)
        ORDER BY created_at DESC
        LIMIT 1
      `;
      chargeRow = fallback;
    }

    return c.json({
      request_log: mapClientRequestLog(logRow),
      charge: chargeRow ?? null,
    });
  });
}
