import {
  createApiServiceEndpointInputSchema,
  createApiServiceInputSchema,
  GatewayError,
  updateApiServiceEndpointInputSchema,
  updateApiServiceInputSchema,
  type ApiServiceChannel,
} from "@gateway/contracts";
import { fastUuidV7 } from "@gateway/db";
import type { SQL } from "bun";
import type { Context, Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import {
  createSqlUpdateBuilder,
  getClientIp,
  parseJsonBody,
  requireUuid,
  writeAuditLog,
} from "../http.ts";
import { loadApiServices } from "../lib/service-queries.ts";
import { createSessionMiddleware } from "../security.ts";

const SERVICE_CHANNEL_PRESET = "http_api";

async function replaceChannels(tx: SQL, serviceId: string, channels: readonly ApiServiceChannel[]) {
  await tx`DELETE FROM public.api_service_channels WHERE service_id = ${serviceId}::uuid`;
  for (const { channel_id, priority, weight } of channels) {
    const [bound] = await tx<{ channel_id: string }[]>`
      INSERT INTO public.api_service_channels (service_id, channel_id, priority, weight)
      SELECT ${serviceId}::uuid, id, ${priority}, ${weight}
      FROM public.channels
      WHERE id = ${channel_id}::uuid AND provider_preset = ${SERVICE_CHANNEL_PRESET}
      RETURNING channel_id
    `;
    if (!bound)
      throw new GatewayError(
        422,
        "service_channel_invalid",
        `Channel ${channel_id} does not exist or does not use the ${SERVICE_CHANNEL_PRESET} preset`,
      );
  }
}

async function lockService(tx: SQL, serviceId: string) {
  const [service] = await tx<{ id: string; slug: string; name: string }[]>`
    SELECT id, slug, name FROM public.api_services WHERE id = ${serviceId}::uuid FOR UPDATE
  `;
  if (!service) throw new GatewayError(404, "service_not_found", "Service not found");
  return service;
}

async function assertUnambiguous(tx: SQL, serviceId: string, method: string, path: string) {
  const shape = (value: string) => value.replaceAll(/\{[^}]*\}/g, "{}");
  const rows = await tx<{ path: string }[]>`
    SELECT path FROM public.api_service_endpoints
    WHERE service_id = ${serviceId}::uuid AND method = ${method}
  `;
  if (rows.some((row) => shape(row.path) === shape(path)))
    throw new GatewayError(
      409,
      "service_endpoint_exists",
      "The service already has an endpoint that matches the same requests",
    );
}

export function registerAdminServiceRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  const requireAdmin = createSessionMiddleware(deps.db, deps.config, "admin");

  const change = async (
    c: Context<ConsoleEnv>,
    serviceId: string,
    write: (tx: SQL) => Promise<{ action: string; targetId: string; payload: object }>,
  ) => {
    await deps.db.begin("isolation level read committed", async (tx) => {
      const { action, targetId, payload } = await write(tx);
      await writeAuditLog(tx, {
        actorUserId: c.get("auth")!.user.id,
        action,
        targetType: "api_service",
        targetId,
        payload: { ...payload },
        ip: getClientIp(c),
      });
    });
    await deps.invalidator.bumpConfigEpoch();
    const [service] = await loadApiServices(deps.db, serviceId);
    return service;
  };

  app.get("/admin/v1/services", requireAdmin, async (c) =>
    c.json({ items: await loadApiServices(deps.db) }),
  );

  app.post("/admin/v1/services", requireAdmin, async (c) => {
    const input = await parseJsonBody(c, createApiServiceInputSchema);
    const id = fastUuidV7();
    const service = await change(c, id, async (tx) => {
      const { slug, name, description, enabled, channels } = input;
      await tx`
        INSERT INTO public.api_services (id, slug, name, description, enabled)
        VALUES (${id}::uuid, ${slug}, ${name}, ${description}, ${enabled})
      `;
      await replaceChannels(tx, id, channels);
      return { action: "service.create", targetId: id, payload: { slug } };
    });
    return c.json({ service }, 201);
  });

  app.patch("/admin/v1/services/:serviceId", requireAdmin, async (c) => {
    const serviceId = requireUuid(c.req.param("serviceId"), "serviceId");
    const { channels, ...fields } = await parseJsonBody(c, updateApiServiceInputSchema);
    const service = await change(c, serviceId, async (tx) => {
      await lockService(tx, serviceId);
      const update = createSqlUpdateBuilder();
      for (const [name, value] of Object.entries(fields)) update.set(name, value);
      if (!update.isEmpty()) {
        const idParam = update.addParam(serviceId);
        await tx.unsafe(
          `UPDATE public.api_services SET ${update.toSetClause()} WHERE id = ${idParam}::uuid`,
          update.params,
        );
      }
      if (channels) await replaceChannels(tx, serviceId, channels);
      const updated = [...Object.keys(fields), ...(channels ? ["channels"] : [])];
      return {
        action: "service.update",
        targetId: serviceId,
        payload: { updated_fields: updated },
      };
    });
    return c.json({ service });
  });

  app.delete("/admin/v1/services/:serviceId", requireAdmin, async (c) => {
    const serviceId = requireUuid(c.req.param("serviceId"), "serviceId");
    await change(c, serviceId, async (tx) => {
      const { slug } = await lockService(tx, serviceId);
      await tx`
        DELETE FROM public.models
        WHERE id IN (
          SELECT model_id FROM public.api_service_endpoints WHERE service_id = ${serviceId}::uuid
        )
      `;
      await tx`DELETE FROM public.api_services WHERE id = ${serviceId}::uuid`;
      return { action: "service.delete", targetId: serviceId, payload: { slug } };
    });
    return c.json({ deleted: true });
  });

  app.post("/admin/v1/services/:serviceId/endpoints", requireAdmin, async (c) => {
    const serviceId = requireUuid(c.req.param("serviceId"), "serviceId");
    const input = await parseJsonBody(c, createApiServiceEndpointInputSchema);
    const modelId = fastUuidV7();
    const service = await change(c, serviceId, async (tx) => {
      const { slug, name } = await lockService(tx, serviceId);
      const { method, path, description, retry_safe, enabled, default_rpm_limit } = input;
      await assertUnambiguous(tx, serviceId, method, path);
      const publicId = `service:${slug}:${method} ${path}`;
      await tx`
        INSERT INTO public.models (
          id, public_id, display_name, provider_family, capabilities, allowed_operations,
          context_window, max_output_tokens, default_rpm_limit, enabled, kind
        )
        VALUES (
          ${modelId}::uuid, ${publicId}, ${`${name} ${method} ${path}`}, ${SERVICE_CHANNEL_PRESET},
          ARRAY['service'], ARRAY['services'], 1, 1, ${default_rpm_limit}, ${enabled}, 'service'
        )
      `;
      await tx`
        INSERT INTO public.api_service_endpoints (model_id, service_id, method, path, description, retry_safe)
        VALUES (${modelId}::uuid, ${serviceId}::uuid, ${method}, ${path}, ${description}, ${retry_safe})
      `;
      return {
        action: "service.endpoint.create",
        targetId: modelId,
        payload: { public_id: publicId },
      };
    });
    const endpoint = service?.endpoints.find((item) => item.model_id === modelId);
    return c.json({ endpoint }, 201);
  });

  app.patch("/admin/v1/services/:serviceId/endpoints/:endpointId", requireAdmin, async (c) => {
    const serviceId = requireUuid(c.req.param("serviceId"), "serviceId");
    const endpointId = requireUuid(c.req.param("endpointId"), "endpointId");
    const input = await parseJsonBody(c, updateApiServiceEndpointInputSchema);
    const { description, retry_safe, enabled, default_rpm_limit } = input;
    const service = await change(c, serviceId, async (tx) => {
      const [updated] = await tx<{ model_id: string }[]>`
        UPDATE public.api_service_endpoints
        SET description = coalesce(${description ?? null}, description),
          retry_safe = coalesce(${retry_safe ?? null}::boolean, retry_safe)
        WHERE model_id = ${endpointId}::uuid AND service_id = ${serviceId}::uuid
        RETURNING model_id
      `;
      if (!updated)
        throw new GatewayError(404, "service_endpoint_not_found", "Service endpoint not found");
      await tx`
        UPDATE public.models
        SET enabled = coalesce(${enabled ?? null}::boolean, enabled),
          default_rpm_limit = CASE
            WHEN ${default_rpm_limit !== undefined} THEN ${default_rpm_limit ?? null}::integer
            ELSE default_rpm_limit
          END
        WHERE id = ${endpointId}::uuid
      `;
      return {
        action: "service.endpoint.update",
        targetId: endpointId,
        payload: { updated_fields: Object.keys(input) },
      };
    });
    return c.json({ endpoint: service?.endpoints.find((item) => item.model_id === endpointId) });
  });

  app.delete("/admin/v1/services/:serviceId/endpoints/:endpointId", requireAdmin, async (c) => {
    const serviceId = requireUuid(c.req.param("serviceId"), "serviceId");
    const endpointId = requireUuid(c.req.param("endpointId"), "endpointId");
    await change(c, serviceId, async (tx) => {
      const [deleted] = await tx<{ public_id: string }[]>`
        DELETE FROM public.models
        WHERE id IN (
          SELECT model_id FROM public.api_service_endpoints
          WHERE model_id = ${endpointId}::uuid AND service_id = ${serviceId}::uuid
        )
        RETURNING public_id
      `;
      if (!deleted)
        throw new GatewayError(404, "service_endpoint_not_found", "Service endpoint not found");
      return { action: "service.endpoint.delete", targetId: endpointId, payload: deleted };
    });
    return c.json({ deleted: true });
  });
}
