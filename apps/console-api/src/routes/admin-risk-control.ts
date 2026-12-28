import {
  GatewayError,
  rateLimitOverridesQuerySchema,
  unlockOrgIpAllowlistInputSchema,
  upsertRateLimitOverrideInputSchema,
} from "@gateway/contracts";
import type { Hono } from "hono";
import { z } from "zod";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import {
  getClientIp,
  parseJsonBody,
  parseOptionalJsonBody,
  parseQuery,
  requireUuid,
  sliceCursorPage,
  TS_ISO_FMT,
  TS_ISO_US_FMT,
  writeAuditLog,
} from "../http.ts";
import { mapOrgRow, orgSelectColumns, type RawOrgRow } from "../lib/org-sql.ts";
import {
  mapOverrideRow,
  upsertOverrideRowInTx,
  type RawOverrideRow,
} from "../lib/rate-limit-queries.ts";
import { requireAdminAuth } from "../middleware/org-guard.ts";

const ORG_COLUMNS_BARE = orgSelectColumns("");

const adminRateLimitOverridesQuerySchema = rateLimitOverridesQuerySchema
  .extend({
    limit: z.coerce.number().int().min(1).max(200).default(100),
    before_updated_at: z.iso.datetime({ offset: true }).optional(),
    before_id: z.uuid().optional(),
  })
  .strict()
  .refine((q) => (q.before_updated_at === undefined) === (q.before_id === undefined), {
    message: "before_updated_at and before_id must be provided together",
  });

export function registerAdminRiskControlRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  app.post("/admin/v1/orgs/:orgId/ip-allowlist/unlock", requireAdminAuth, async (c) => {
    const auth = c.get("auth")!;
    const orgId = requireUuid(c.req.param("orgId"), "orgId");
    const input = await parseOptionalJsonBody(c, unlockOrgIpAllowlistInputSchema, {});
    const ip = getClientIp(c);

    const organization = await deps.db.begin("isolation level read committed", async (tx) => {
      const [existing] = await tx<
        {
          id: string;
          allowed_ip_cidrs: string[] | null;
          enforce_ip_allowlist_on_console: boolean;
        }[]
      >`
        SELECT id, allowed_ip_cidrs, enforce_ip_allowlist_on_console
        FROM public.organizations
        WHERE id = ${orgId}::uuid
        FOR UPDATE
      `;
      if (!existing) {
        throw new GatewayError(404, "organization_not_found", "Organization not found");
      }

      const [updated] = await tx.unsafe<RawOrgRow[]>(
        input.clear_cidrs
          ? `UPDATE public.organizations
             SET enforce_ip_allowlist_on_console = false, allowed_ip_cidrs = '{}'::text[]
             WHERE id = $1::uuid
             RETURNING ${ORG_COLUMNS_BARE}`
          : `UPDATE public.organizations
             SET enforce_ip_allowlist_on_console = false
             WHERE id = $1::uuid
             RETURNING ${ORG_COLUMNS_BARE}`,
        [orgId],
      );

      await writeAuditLog(tx, {
        actorUserId: auth.user.id,
        organizationId: orgId,
        action: "org.ip_allowlist.unlock",
        targetType: "organization",
        targetId: orgId,
        payload: {
          clear_cidrs: input.clear_cidrs,
          reason: input.reason ?? null,
          previous_enforce_on_console: existing.enforce_ip_allowlist_on_console,
          previous_cidrs_count: Array.isArray(existing.allowed_ip_cidrs)
            ? existing.allowed_ip_cidrs.length
            : 0,
        },
        ip,
      });
      return mapOrgRow(updated!);
    });

    await deps.invalidator.bumpConfigEpoch();
    return c.json({ unlocked: true, organization });
  });

  app.get("/admin/v1/rate-limit-overrides", requireAdminAuth, async (c) => {
    const query = parseQuery(c, adminRateLimitOverridesQuerySchema);
    const rows = await deps.db<RawOverrideRow[]>`
      SELECT
        r.id,
        r.scope_type,
        r.scope_id,
        r.organization_id,
        r.api_key_id,
        r.model_id,
        m.public_id AS model_public_id,
        o.name AS organization_name,
        k.name AS api_key_name,
        k.key_prefix AS api_key_prefix,
        r.rpm_limit,
        r.tpm_limit::text AS tpm_limit,
        r.max_concurrency,
        to_char(r.created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at,
        to_char(r.updated_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS updated_at,
        to_char(r.updated_at AT TIME ZONE 'UTC', ${TS_ISO_US_FMT}) AS cursor_updated_at
      FROM public.rate_limit_overrides r
      JOIN public.models m ON m.id = r.model_id
      JOIN public.organizations o ON o.id = r.organization_id
      LEFT JOIN public.api_keys k ON k.id = r.api_key_id
      WHERE (${query.organization_id ?? null}::uuid IS NULL OR r.organization_id = ${query.organization_id ?? null}::uuid)
        AND (${query.api_key_id ?? null}::uuid IS NULL OR r.api_key_id = ${query.api_key_id ?? null}::uuid)
        AND (${query.model_id ?? null}::uuid IS NULL OR r.model_id = ${query.model_id ?? null}::uuid)
        AND (${query.scope_type ?? null}::text IS NULL OR r.scope_type = ${query.scope_type ?? null}::text)
        AND (
          ${query.before_updated_at ?? null}::timestamptz IS NULL
          OR (r.updated_at, r.id) < (${query.before_updated_at ?? null}::timestamptz, ${query.before_id ?? null}::uuid)
        )
      ORDER BY r.updated_at DESC, r.id DESC
      LIMIT ${query.limit + 1}
    `;
    const page = sliceCursorPage(
      rows,
      query.limit,
      (last) => ({
        before_updated_at: last.cursor_updated_at ?? last.updated_at,
        before_id: last.id,
      }),
      mapOverrideRow,
    );
    return c.json({ items: page.items, next_cursor: page.nextCursor });
  });

  app.put("/admin/v1/rate-limit-overrides", requireAdminAuth, async (c) => {
    const auth = c.get("auth")!;
    const input = await parseJsonBody(c, upsertRateLimitOverrideInputSchema);
    const ip = getClientIp(c);

    const override = await deps.db.begin("isolation level read committed", async (tx) => {
      const [model] = await tx<{ id: string; public_id: string }[]>`
        SELECT id, public_id FROM public.models WHERE id = ${input.model_id}::uuid
      `;
      if (!model) throw new GatewayError(404, "model_not_found", "Model not found");

      let organizationId: string;
      let apiKeyId: string | null = null;
      if (input.scope_type === "ORG") {
        const [org] = await tx<{ id: string }[]>`
          SELECT id FROM public.organizations WHERE id = ${input.scope_id}::uuid
        `;
        if (!org) throw new GatewayError(404, "organization_not_found", "Organization not found");
        organizationId = org.id;
      } else {
        const [key] = await tx<{ id: string; organization_id: string }[]>`
          SELECT id, organization_id FROM public.api_keys WHERE id = ${input.scope_id}::uuid
        `;
        if (!key) throw new GatewayError(404, "api_key_not_found", "API key not found");
        organizationId = key.organization_id;
        apiKeyId = key.id;
      }

      const mapped = await upsertOverrideRowInTx(tx, {
        scopeType: input.scope_type,
        scopeId: input.scope_id,
        organizationId,
        apiKeyId,
        modelId: input.model_id,
        modelPublicId: model.public_id,
        rpmLimit: input.rpm_limit ?? null,
        tpmLimit: input.tpm_limit ?? null,
        maxConcurrency: input.max_concurrency ?? null,
      });

      await writeAuditLog(tx, {
        actorUserId: auth.user.id,
        organizationId,
        action: "rate_limit_override.upsert",
        targetType: "rate_limit_override",
        targetId: mapped.id,
        payload: {
          scope_type: input.scope_type,
          scope_id: input.scope_id,
          model_id: input.model_id,
          model_public_id: model.public_id,
          rpm_limit: input.rpm_limit ?? null,
          tpm_limit: input.tpm_limit ?? null,
          max_concurrency: input.max_concurrency ?? null,
        },
        ip,
      });
      return mapped;
    });

    await deps.invalidator.bumpConfigEpoch();
    return c.json({ override });
  });

  app.delete("/admin/v1/rate-limit-overrides/:overrideId", requireAdminAuth, async (c) => {
    const auth = c.get("auth")!;
    const overrideId = requireUuid(c.req.param("overrideId"), "overrideId");
    const ip = getClientIp(c);

    await deps.db.begin("isolation level read committed", async (tx) => {
      const [deleted] = await tx<
        {
          id: string;
          organization_id: string;
          scope_type: string;
          scope_id: string;
          model_id: string;
        }[]
      >`
        DELETE FROM public.rate_limit_overrides
        WHERE id = ${overrideId}::uuid
        RETURNING id, organization_id, scope_type, scope_id, model_id
      `;
      if (!deleted) {
        throw new GatewayError(404, "override_not_found", "Rate limit override not found");
      }
      await writeAuditLog(tx, {
        actorUserId: auth.user.id,
        organizationId: deleted.organization_id,
        action: "rate_limit_override.delete",
        targetType: "rate_limit_override",
        targetId: deleted.id,
        payload: {
          scope_type: deleted.scope_type,
          scope_id: deleted.scope_id,
          model_id: deleted.model_id,
        },
        ip,
      });
    });

    await deps.invalidator.bumpConfigEpoch();
    return c.json({ deleted: true });
  });
}
