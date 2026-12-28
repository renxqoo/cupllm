import { GatewayError, upsertKeyModelLimitInputSchema } from "@gateway/contracts";
import type { Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import { getClientIp, parseJsonBody, requireUuid, TS_ISO_FMT, writeAuditLog } from "../http.ts";
import { computeEffectiveOrgLimit, loadDefaultOrgRateLimits } from "../lib/org-sql.ts";
import {
  mapOverrideRow,
  upsertOverrideRowInTx,
  type RawOverrideRow,
} from "../lib/rate-limit-queries.ts";
import { requireClientAuth, requireOrgRole } from "../middleware/org-guard.ts";

export function registerClientRiskControlRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  app.get("/api/v1/orgs/:orgId/rate-limit-overrides", requireClientAuth, async (c) => {
    const auth = c.get("auth")!;
    const orgId = requireUuid(c.req.param("orgId"), "orgId");
    const actor = await requireOrgRole(c, deps.db, orgId, auth.user.id);

    const [[orgRow], defaults, modelRows, overrideRows] = await Promise.all([
      deps.db<{ max_concurrency: number; rpm_limit: number | null; tpm_limit: string | null }[]>`
        SELECT max_concurrency, rpm_limit, tpm_limit::text
        FROM public.organizations
        WHERE id = ${orgId}::uuid
      `,
      loadDefaultOrgRateLimits(deps.db),
      deps.db<
        {
          id: string;
          public_id: string;
          display_name: string;
          default_rpm_limit: number | null;
          default_tpm_limit: string | null;
          default_max_concurrency: number | null;
        }[]
      >`
        SELECT id, public_id, display_name,
          default_rpm_limit, default_tpm_limit::text, default_max_concurrency
        FROM public.models
        WHERE enabled = true
        ORDER BY public_id ASC
      `,
      deps.db<RawOverrideRow[]>`
        SELECT
          r.id,
          r.scope_type,
          r.scope_id,
          r.organization_id,
          r.api_key_id,
          r.model_id,
          m.public_id AS model_public_id,
          k.name AS api_key_name,
          k.key_prefix AS api_key_prefix,
          r.rpm_limit,
          r.tpm_limit::text AS tpm_limit,
          r.max_concurrency,
          to_char(r.created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at,
          to_char(r.updated_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS updated_at
        FROM public.rate_limit_overrides r
        JOIN public.models m ON m.id = r.model_id
        LEFT JOIN public.api_keys k ON k.id = r.api_key_id
        WHERE r.organization_id = ${orgId}::uuid
          AND (
            ${actor.role !== "MEMBER"}::boolean
            OR r.scope_type = 'ORG'
            OR k.member_user_id = ${auth.user.id}::uuid
          )
        ORDER BY r.scope_type ASC, m.public_id ASC, r.updated_at DESC
      `,
    ]);
    if (!orgRow) throw new GatewayError(404, "organization_not_found", "Organization not found");

    const orgTpm = orgRow.tpm_limit !== null ? Number(orgRow.tpm_limit) : null;
    const orgModelOverrideByModelId = new Map<string, RawOverrideRow>();
    for (const row of overrideRows) {
      if (row.scope_type === "ORG") orgModelOverrideByModelId.set(row.model_id, row);
    }

    const modelLimits = modelRows
      .map((m) => {
        const om = orgModelOverrideByModelId.get(m.id);
        const defTpm = m.default_tpm_limit !== null ? Number(m.default_tpm_limit) : null;
        const omTpm = om && om.tpm_limit !== null ? Number(om.tpm_limit) : null;
        return {
          model_id: m.id,
          model_public_id: m.public_id,
          display_name: m.display_name,
          default_rpm_limit: m.default_rpm_limit,
          default_tpm_limit: defTpm,
          default_max_concurrency: m.default_max_concurrency,
          effective_org_rpm_limit: om && om.rpm_limit !== null ? om.rpm_limit : m.default_rpm_limit,
          effective_org_tpm_limit: om && om.tpm_limit !== null ? omTpm : defTpm,
          effective_org_max_concurrency:
            om && om.max_concurrency !== null ? om.max_concurrency : m.default_max_concurrency,
        };
      })
      .filter(
        (m) =>
          m.default_rpm_limit !== null ||
          m.default_tpm_limit !== null ||
          m.default_max_concurrency !== null ||
          orgModelOverrideByModelId.has(m.model_id),
      );

    return c.json({
      org_limits: {
        max_concurrency: orgRow.max_concurrency,
        rpm_limit: orgRow.rpm_limit,
        tpm_limit: orgTpm,
        effective_rpm_limit: computeEffectiveOrgLimit(orgRow.rpm_limit, defaults.defaultOrgRpm),
        effective_tpm_limit: computeEffectiveOrgLimit(orgTpm, defaults.defaultOrgTpm),
      },
      model_limits: modelLimits,
      items: overrideRows
        .filter((row) => actor.role !== "MEMBER" || row.scope_type === "API_KEY")
        .map(mapOverrideRow),
    });
  });

  app.put(
    "/api/v1/orgs/:orgId/api-keys/:keyId/model-limits/:modelId",
    requireClientAuth,
    async (c) => {
      const auth = c.get("auth")!;
      const orgId = requireUuid(c.req.param("orgId"), "orgId");
      const keyId = requireUuid(c.req.param("keyId"), "keyId");
      const modelId = requireUuid(c.req.param("modelId"), "modelId");
      await requireOrgRole(c, deps.db, orgId, auth.user.id, ["OWNER", "ADMIN"]);
      const input = await parseJsonBody(c, upsertKeyModelLimitInputSchema);
      const ip = getClientIp(c);

      const override = await deps.db.begin("isolation level read committed", async (tx) => {
        const [key] = await tx<{ id: string }[]>`
          SELECT id FROM public.api_keys
          WHERE id = ${keyId}::uuid AND organization_id = ${orgId}::uuid
        `;
        if (!key) throw new GatewayError(404, "api_key_not_found", "API key not found");
        const [model] = await tx<{ id: string; public_id: string }[]>`
          SELECT id, public_id FROM public.models WHERE id = ${modelId}::uuid
        `;
        if (!model) throw new GatewayError(404, "model_not_found", "Model not found");

        const mapped = await upsertOverrideRowInTx(tx, {
          scopeType: "API_KEY",
          scopeId: keyId,
          organizationId: orgId,
          apiKeyId: keyId,
          modelId,
          modelPublicId: model.public_id,
          rpmLimit: input.rpm_limit ?? null,
          tpmLimit: input.tpm_limit ?? null,
          maxConcurrency: input.max_concurrency ?? null,
        });

        await writeAuditLog(tx, {
          actorUserId: auth.user.id,
          organizationId: orgId,
          action: "key_model_limit.upsert",
          targetType: "rate_limit_override",
          targetId: mapped.id,
          payload: {
            api_key_id: keyId,
            model_id: modelId,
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
    },
  );

  app.delete(
    "/api/v1/orgs/:orgId/api-keys/:keyId/model-limits/:modelId",
    requireClientAuth,
    async (c) => {
      const auth = c.get("auth")!;
      const orgId = requireUuid(c.req.param("orgId"), "orgId");
      const keyId = requireUuid(c.req.param("keyId"), "keyId");
      const modelId = requireUuid(c.req.param("modelId"), "modelId");
      await requireOrgRole(c, deps.db, orgId, auth.user.id, ["OWNER", "ADMIN"]);
      const ip = getClientIp(c);

      await deps.db.begin("isolation level read committed", async (tx) => {
        const [deleted] = await tx<{ id: string }[]>`
          DELETE FROM public.rate_limit_overrides
          WHERE scope_type = 'API_KEY'
            AND scope_id = ${keyId}::uuid
            AND organization_id = ${orgId}::uuid
            AND model_id = ${modelId}::uuid
          RETURNING id
        `;
        if (!deleted) {
          throw new GatewayError(404, "override_not_found", "API key model limit not found");
        }
        await writeAuditLog(tx, {
          actorUserId: auth.user.id,
          organizationId: orgId,
          action: "key_model_limit.delete",
          targetType: "rate_limit_override",
          targetId: deleted.id,
          payload: { api_key_id: keyId, model_id: modelId },
          ip,
        });
      });

      await deps.invalidator.bumpConfigEpoch();
      return c.json({ deleted: true });
    },
  );
}
