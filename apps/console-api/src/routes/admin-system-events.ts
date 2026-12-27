import {
  GatewayError,
  SYSTEM_EVENT_SEVERITY,
  systemEventsQuerySchema,
  type SystemEventView,
} from "@gateway/contracts";
import type { Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import {
  getClientIp,
  parseJsonField,
  parseQuery,
  requireUuid,
  sliceCursorPage,
  TS_ISO_FMT,
  TS_ISO_US_FMT,
  writeAuditLog,
} from "../http.ts";
import { createSessionMiddleware } from "../security.ts";

type SystemEventRow = Omit<SystemEventView, "severity" | "occurrences" | "detail"> & {
  occurrences: string;
  detail: Record<string, unknown> | string;
  cursor_last_seen_at?: string;
};

function mapSystemEvent({ cursor_last_seen_at: _cursor, ...row }: SystemEventRow): SystemEventView {
  return {
    ...row,
    severity: SYSTEM_EVENT_SEVERITY[row.code],
    occurrences: Number(row.occurrences),
    detail: parseJsonField<Record<string, unknown>>(row.detail, {}),
  };
}

export function registerAdminSystemEventRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  const requireAdmin = createSessionMiddleware(deps.db, deps.config, "admin");

  app.get("/admin/v1/system-events", requireAdmin, async (c) => {
    const query = parseQuery(c, systemEventsQuerySchema);
    const status = query.status ?? null;
    const service = query.service ?? null;
    const before = query.before_last_seen_at ?? null;
    const [rows, [count]] = await Promise.all([
      deps.db<SystemEventRow[]>`
        SELECT
          id, service, code, subject, message, detail,
          occurrences::text,
          to_char(first_seen_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS first_seen_at,
          to_char(last_seen_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS last_seen_at,
          to_char(last_seen_at AT TIME ZONE 'UTC', ${TS_ISO_US_FMT}) AS cursor_last_seen_at,
          to_char(resolved_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS resolved_at,
          resolved_by_user_id
        FROM public.system_events
        WHERE (${status}::text IS NULL OR (resolved_at IS NULL) = (${status}::text = 'OPEN'))
          AND (${service}::text IS NULL OR service = ${service}::text)
          AND (
            ${before}::timestamptz IS NULL
            OR (last_seen_at, id) < (${before}::timestamptz, ${query.before_id ?? null}::uuid)
          )
        ORDER BY last_seen_at DESC, id DESC
        LIMIT ${query.limit + 1}
      `,
      deps.db<{ total: string }[]>`
        SELECT count(*)::text AS total
        FROM public.system_events
        WHERE (${status}::text IS NULL OR (resolved_at IS NULL) = (${status}::text = 'OPEN'))
          AND (${service}::text IS NULL OR service = ${service}::text)
      `,
    ]);
    const page = sliceCursorPage(
      rows,
      query.limit,
      (last) => ({
        before_last_seen_at: last.cursor_last_seen_at ?? last.last_seen_at,
        before_id: last.id,
      }),
      mapSystemEvent,
    );
    return c.json({
      items: page.items,
      next_cursor: page.nextCursor,
      total: Number(count?.total ?? "0"),
    });
  });

  app.post("/admin/v1/system-events/:eventId/resolve", requireAdmin, async (c) => {
    const eventId = requireUuid(c.req.param("eventId"), "eventId");
    const actorUserId = c.get("auth")!.user.id;
    const event = await deps.db.begin("isolation level read committed", async (tx) => {
      const [row] = await tx<SystemEventRow[]>`
        UPDATE public.system_events
        SET resolved_at = now(), resolved_by_user_id = ${actorUserId}::uuid
        WHERE id = ${eventId}::uuid
        RETURNING
          id, service, code, subject, message, detail,
          occurrences::text,
          to_char(first_seen_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS first_seen_at,
          to_char(last_seen_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS last_seen_at,
          to_char(resolved_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS resolved_at,
          resolved_by_user_id
      `;
      if (!row) throw new GatewayError(404, "system_event_not_found", "System event not found");
      await writeAuditLog(tx, {
        actorUserId,
        action: "system_event.resolve",
        targetType: "system_event",
        targetId: eventId,
        payload: { service: row.service, code: row.code, subject: row.subject },
        ip: getClientIp(c),
      });
      return mapSystemEvent(row);
    });
    return c.json({ event });
  });
}
