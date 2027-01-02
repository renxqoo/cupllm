import { operations, type Operation } from "@gateway/ai/values";
import {
  GatewayError,
  modelContextWindowSchema,
  UpstreamPreDispatchError,
  type ModelRouteView,
  type ModelView,
} from "@gateway/contracts";
import { fastUuidV7 } from "@gateway/db";
import { discoverChannelModels } from "@gateway/providers";
import type { Hono } from "hono";
import { z } from "zod";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import {
  getClientIp,
  parseJsonBody,
  parseOptionalJsonBody,
  requireUuid,
  TS_ISO_FMT,
  writeAuditLog,
} from "../http.ts";
import {
  DEFAULT_MODEL_CAPABILITIES,
  assertRoutableModel,
  mapModel,
  mapRoute,
  type RawModelRow,
  type RawRouteRow,
} from "../lib/catalog-queries.ts";
import { loadChannelAndSecret } from "../lib/channel-probe.ts";
import { requireAdminAuth } from "../middleware/org-guard.ts";

const discoverBodySchema = z
  .object({
    channel_key_id: z.uuid().optional(),
  })
  .strict();

const onboardingItemSchema = z
  .object({
    upstream_model_id: z.string().trim().min(1).max(200),
    public_id: z.string().trim().min(1).max(150).optional(),
    display_name: z.string().trim().min(1).max(150).optional(),
    provider_family: z.string().trim().min(1).max(64).optional(),
    capabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    allowed_operations: z.array(z.enum(operations)).max(32).optional(),
    context_window: modelContextWindowSchema.optional(),
    max_output_tokens: z.number().int().min(1).max(10_000_000).optional(),
    priority: z.number().int().min(0).max(100_000).optional(),
    weight: z.number().int().min(0).max(100_000).optional(),
    operations: z.array(z.enum(operations)).max(32).optional(),
  })
  .strict();

const onboardingPreviewBodySchema = z
  .object({
    channel_id: z.uuid(),
    discover: z.boolean().optional(),
    channel_key_id: z.uuid().optional(),
    upstream_model_ids: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
    items: z.array(onboardingItemSchema).max(500).optional(),
  })
  .strict();

const onboardingApplyBodySchema = z
  .object({
    channel_id: z.uuid(),
    items: z.array(onboardingItemSchema).min(1).max(500),
  })
  .strict();

type NormalizedOnboardingItem = {
  readonly upstream_model_id: string;
  readonly public_id: string;
  readonly display_name: string;
  readonly provider_family: string;
  readonly capabilities: readonly string[];
  readonly allowed_operations: readonly Operation[];
  readonly context_window: number;
  readonly max_output_tokens: number;
  readonly priority: number;
  readonly weight: number;
  readonly operations: readonly Operation[];
};

function normalizeItems(
  rawItems: readonly z.infer<typeof onboardingItemSchema>[],
  defaultProviderFamily: string,
): NormalizedOnboardingItem[] {
  const seen = new Set<string>();
  const out: NormalizedOnboardingItem[] = [];
  for (const item of rawItems) {
    const publicId = (item.public_id ?? item.upstream_model_id).slice(0, 150);
    if (seen.has(publicId)) continue;
    seen.add(publicId);
    const ops = item.operations ?? [];
    const allowedOps = item.allowed_operations ?? ops;
    out.push({
      upstream_model_id: item.upstream_model_id,
      public_id: publicId,
      display_name: (item.display_name ?? publicId).slice(0, 150),
      provider_family: (item.provider_family ?? defaultProviderFamily).slice(0, 64),
      capabilities: item.capabilities ?? [...DEFAULT_MODEL_CAPABILITIES],
      allowed_operations: allowedOps,
      context_window: item.context_window ?? 128_000,
      max_output_tokens: item.max_output_tokens ?? 8_192,
      priority: item.priority ?? 100,
      weight: item.weight ?? 100,
      operations: ops,
    });
  }
  return out;
}

export function registerAdminOnboardingRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  app.post("/admin/v1/channels/:channelId/discover-models", requireAdminAuth, async (c) => {
    const channelId = requireUuid(c.req.param("channelId"), "channelId");
    const input = await parseOptionalJsonBody(c, discoverBodySchema, {});
    const { channel, routingPolicy, secret } = await loadChannelAndSecret(
      deps.db,
      deps,
      channelId,
      { channelKeyId: input.channel_key_id },
    );

    let discovered;
    try {
      discovered = await discoverChannelModels({
        providerPreset: channel.provider_preset,
        baseUrl: channel.base_url,
        routingPolicy,
        secret,
        allowPrivateUpstream: deps.config.allowPrivateUpstream,
        privateUpstreamCidrs: deps.config.privateUpstreamCidrs,
        fetchImpl: deps.upstreamFetch,
      });
    } catch (error) {
      if (error instanceof UpstreamPreDispatchError && error.code === "unsafe_upstream") {
        throw new GatewayError(400, "ssrf_blocked", error.message);
      }
      throw error;
    }

    const publicIds = discovered.map((m) => m.suggested_public_id);
    const existingModels =
      publicIds.length > 0
        ? await deps.db<{ id: string; public_id: string }[]>`
            SELECT id, public_id
            FROM public.models
            WHERE public_id = ANY(${publicIds}::text[])
          `
        : [];
    const modelIdByPublicId = new Map(existingModels.map((m) => [m.public_id, m.id]));
    const existingModelIds = existingModels.map((m) => m.id);
    const existingRoutes =
      existingModelIds.length > 0
        ? await deps.db<{ model_id: string }[]>`
            SELECT model_id
            FROM public.model_routes
            WHERE channel_id = ${channelId}::uuid
              AND model_id = ANY(${existingModelIds}::uuid[])
          `
        : [];
    const routedModelIds = new Set(existingRoutes.map((r) => r.model_id));

    const models = discovered.map((m) => {
      const existingModelId = modelIdByPublicId.get(m.suggested_public_id) ?? null;
      return {
        ...m,
        already_exists: existingModelId !== null,
        route_exists: existingModelId !== null && routedModelIds.has(existingModelId),
      };
    });

    return c.json({
      channel_id: channelId,
      total: models.length,
      models,
    });
  });

  app.post("/admin/v1/models/onboarding/preview", requireAdminAuth, async (c) => {
    const input = await parseJsonBody(c, onboardingPreviewBodySchema);
    const shouldDiscover = input.discover === true || !input.items || input.items.length === 0;

    let candidates: NormalizedOnboardingItem[];
    if (shouldDiscover) {
      const { channel, routingPolicy, secret } = await loadChannelAndSecret(
        deps.db,
        deps,
        input.channel_id,
        { channelKeyId: input.channel_key_id },
      );
      let discovered;
      try {
        discovered = await discoverChannelModels({
          providerPreset: channel.provider_preset,
          baseUrl: channel.base_url,
          routingPolicy,
          secret,
          allowPrivateUpstream: deps.config.allowPrivateUpstream,
          privateUpstreamCidrs: deps.config.privateUpstreamCidrs,
          fetchImpl: deps.upstreamFetch,
        });
      } catch (error) {
        if (error instanceof UpstreamPreDispatchError && error.code === "unsafe_upstream") {
          throw new GatewayError(400, "ssrf_blocked", error.message);
        }
        throw error;
      }
      const filterSet = input.upstream_model_ids ? new Set(input.upstream_model_ids) : null;
      const filtered = filterSet
        ? discovered.filter((m) => filterSet.has(m.upstream_model_id))
        : discovered;
      candidates = normalizeItems(
        filtered.map((m) => ({
          upstream_model_id: m.upstream_model_id,
          public_id: m.suggested_public_id,
          display_name: m.display_name,
          provider_family: m.provider_family,
          capabilities: [...m.capabilities],
          context_window: m.context_window,
          max_output_tokens: m.max_output_tokens,
        })),
        channel.provider_preset,
      );
    } else {
      const [channel] = await deps.db<{ id: string; provider_preset: string }[]>`
        SELECT id, provider_preset FROM public.channels WHERE id = ${input.channel_id}::uuid
      `;
      if (!channel) throw new GatewayError(404, "channel_not_found", "Channel not found");
      candidates = normalizeItems(input.items!, channel.provider_preset);
    }

    const publicIds = candidates.map((item) => item.public_id);
    const existingModels =
      publicIds.length > 0
        ? await deps.db<{ id: string; public_id: string }[]>`
            SELECT id, public_id
            FROM public.models
            WHERE public_id = ANY(${publicIds}::text[])
          `
        : [];
    const modelIdByPublicId = new Map(existingModels.map((m) => [m.public_id, m.id]));
    const existingModelIds = existingModels.map((m) => m.id);
    const existingRoutes =
      existingModelIds.length > 0
        ? await deps.db<{ model_id: string }[]>`
            SELECT model_id
            FROM public.model_routes
            WHERE channel_id = ${input.channel_id}::uuid
              AND model_id = ANY(${existingModelIds}::uuid[])
          `
        : [];
    const routedModelIds = new Set(existingRoutes.map((r) => r.model_id));

    let existingModelsCount = 0;
    let toCreateModelsCount = 0;
    let existingRoutesCount = 0;
    let toCreateRoutesCount = 0;

    const items = candidates.map((item) => {
      const existingModelId = modelIdByPublicId.get(item.public_id) ?? null;
      const modelExists = existingModelId !== null;
      const routeExists = existingModelId !== null && routedModelIds.has(existingModelId);
      if (modelExists) existingModelsCount += 1;
      else toCreateModelsCount += 1;
      if (routeExists) existingRoutesCount += 1;
      else toCreateRoutesCount += 1;
      return {
        ...item,
        suggested_public_id: item.public_id,
        model_exists: modelExists,
        route_exists: routeExists,
        existing_model_id: existingModelId,
        already_exists: modelExists,
      };
    });

    return c.json({
      channel_id: input.channel_id,
      existing: existingModelsCount,
      to_create: toCreateModelsCount,
      summary: {
        total: items.length,
        existing_models: existingModelsCount,
        to_create_models: toCreateModelsCount,
        existing_routes: existingRoutesCount,
        to_create_routes: toCreateRoutesCount,
      },
      items,
    });
  });

  app.post("/admin/v1/models/onboarding/apply", requireAdminAuth, async (c) => {
    const auth = c.get("auth")!;
    const input = await parseJsonBody(c, onboardingApplyBodySchema);
    const ip = getClientIp(c);

    const outcome = await deps.db.begin("isolation level read committed", async (tx) => {
      const [channel] = await tx<{ id: string; name: string; provider_preset: string }[]>`
        SELECT id, name, provider_preset
        FROM public.channels
        WHERE id = ${input.channel_id}::uuid
      `;
      if (!channel) throw new GatewayError(404, "channel_not_found", "Channel not found");

      const normalized = normalizeItems(input.items, channel.provider_preset);
      let createdModels = 0;
      let createdRoutes = 0;
      let skippedModels = 0;
      let skippedRoutes = 0;
      const modelsOut: ModelView[] = [];
      const routesOut: ModelRouteView[] = [];

      if (normalized.length > 0) {
        const modelIds = normalized.map(() => fastUuidV7());
        const publicIds = normalized.map((item) => item.public_id);
        const displayNames = normalized.map((item) => item.display_name);
        const providerFamilies = normalized.map((item) => item.provider_family);
        const capabilitiesJson = normalized.map((item) => JSON.stringify(item.capabilities));
        const allowedOpsJson = normalized.map((item) => JSON.stringify(item.allowed_operations));
        const contextWindows = normalized.map((item) => item.context_window);
        const maxOutputTokens = normalized.map((item) => item.max_output_tokens);

        const insertedModels = await tx<RawModelRow[]>`
          INSERT INTO public.models (
            id, public_id, display_name, provider_family, capabilities, allowed_operations,
            context_window, max_output_tokens, enabled
          )
          SELECT
            v.id,
            v.public_id,
            v.display_name,
            v.provider_family,
            ARRAY(SELECT jsonb_array_elements_text(v.capabilities::jsonb)),
            ARRAY(SELECT jsonb_array_elements_text(v.allowed_operations::jsonb)),
            v.context_window,
            v.max_output_tokens,
            true
          FROM UNNEST(
            ${tx.array(modelIds, "UUID")},
            ${tx.array(publicIds, "TEXT")},
            ${tx.array(displayNames, "TEXT")},
            ${tx.array(providerFamilies, "TEXT")},
            ${tx.array(capabilitiesJson, "TEXT")},
            ${tx.array(allowedOpsJson, "TEXT")},
            ${tx.array(contextWindows, "INTEGER")},
            ${tx.array(maxOutputTokens, "INTEGER")}
          ) AS v(
            id, public_id, display_name, provider_family, capabilities, allowed_operations,
            context_window, max_output_tokens
          )
          ON CONFLICT (public_id) DO NOTHING
          RETURNING
            id,
            public_id,
            display_name,
            provider_family,
            capabilities,
            allowed_operations,
            context_window,
            max_output_tokens,
            default_rpm_limit,
            default_tpm_limit::text AS default_tpm_limit,
            default_max_concurrency,
            enabled,
            kind,
            to_char(created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at
        `;
        const insertedModelByPublicId = new Map(insertedModels.map((row) => [row.public_id, row]));
        const missingPublicIds = normalized
          .filter((item) => !insertedModelByPublicId.has(item.public_id))
          .map((item) => item.public_id);

        const existingModelByPublicId = new Map<string, { id: string; kind: string }>();
        if (missingPublicIds.length > 0) {
          const existingRows = await tx<{ id: string; public_id: string; kind: string }[]>`
            SELECT id, public_id, kind
            FROM public.models
            WHERE public_id = ANY(${tx.array(missingPublicIds, "TEXT")})
          `;
          for (const row of existingRows) {
            existingModelByPublicId.set(row.public_id, { id: row.id, kind: row.kind });
          }
        }

        const routeCandidates: {
          readonly item: NormalizedOnboardingItem;
          readonly targetModelId: string;
        }[] = [];
        for (const item of normalized) {
          const inserted = insertedModelByPublicId.get(item.public_id);
          if (inserted) {
            createdModels += 1;
            modelsOut.push(mapModel(inserted));
            routeCandidates.push({ item, targetModelId: inserted.id });
          } else {
            skippedModels += 1;
            const existing = existingModelByPublicId.get(item.public_id);
            if (!existing) continue;
            assertRoutableModel(existing.kind);
            routeCandidates.push({ item, targetModelId: existing.id });
          }
        }

        if (routeCandidates.length > 0) {
          const routeIds = routeCandidates.map(() => fastUuidV7());
          const routeModelIds = routeCandidates.map((entry) => entry.targetModelId);
          const upstreamModelIds = routeCandidates.map((entry) => entry.item.upstream_model_id);
          const routeOpsJson = routeCandidates.map((entry) =>
            JSON.stringify(entry.item.operations),
          );
          const priorities = routeCandidates.map((entry) => entry.item.priority);
          const weights = routeCandidates.map((entry) => entry.item.weight);

          const insertedRoutes = await tx<RawRouteRow[]>`
            INSERT INTO public.model_routes (
              id, model_id, channel_id, upstream_model_id, operations, priority, weight, enabled
            )
            SELECT
              v.id,
              v.model_id,
              ${channel.id}::uuid,
              v.upstream_model_id,
              ARRAY(SELECT jsonb_array_elements_text(v.operations::jsonb)),
              v.priority,
              v.weight,
              true
            FROM UNNEST(
              ${tx.array(routeIds, "UUID")},
              ${tx.array(routeModelIds, "UUID")},
              ${tx.array(upstreamModelIds, "TEXT")},
              ${tx.array(routeOpsJson, "TEXT")},
              ${tx.array(priorities, "INTEGER")},
              ${tx.array(weights, "INTEGER")}
            ) AS v(id, model_id, upstream_model_id, operations, priority, weight)
            ON CONFLICT (model_id, channel_id) DO NOTHING
            RETURNING
              id,
              model_id,
              channel_id,
              upstream_model_id,
              operations,
              request_policy,
              retry_policy,
              fallback_subsidy_policy,
              priority,
              weight,
              enabled
          `;
          const insertedRouteByModelId = new Map(insertedRoutes.map((row) => [row.model_id, row]));
          for (const entry of routeCandidates) {
            const insertedRoute = insertedRouteByModelId.get(entry.targetModelId);
            if (insertedRoute) {
              createdRoutes += 1;
              routesOut.push(mapRoute(insertedRoute));
            } else {
              skippedRoutes += 1;
            }
          }
        }
      }

      await writeAuditLog(tx, {
        actorUserId: auth.user.id,
        action: "models.onboarding.apply",
        targetType: "channel",
        targetId: channel.id,
        payload: {
          channel_name: channel.name,
          submitted: normalized.length,
          created_models: createdModels,
          created_routes: createdRoutes,
          skipped_models: skippedModels,
          skipped_routes: skippedRoutes,
        },
        ip,
      });

      return {
        createdModels,
        createdRoutes,
        skippedModels,
        skippedRoutes,
        models: modelsOut,
        routes: routesOut,
      };
    });

    if (outcome.createdModels > 0 || outcome.createdRoutes > 0) {
      await deps.invalidator.bumpConfigEpoch();
    }

    return c.json({
      channel_id: input.channel_id,
      created_models: outcome.createdModels,
      created_routes: outcome.createdRoutes,
      skipped_models: outcome.skippedModels,
      skipped_routes: outcome.skippedRoutes,
      skipped_existing: outcome.skippedRoutes,
      models: outcome.models,
      routes: outcome.routes,
    });
  });
}
