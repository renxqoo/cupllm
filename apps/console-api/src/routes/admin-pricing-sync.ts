import type { Dimension } from "@gateway/ai/values";
import {
  GatewayError,
  previewFormulaInputSchema,
  pricingSyncApplyInputSchema,
  pricingSyncPreviewInputSchema,
  simulatePricingSchema,
} from "@gateway/contracts";
import { loadCurrencyDecimalsMap } from "@gateway/db";
import {
  extractDisplayRatesFromPriceVersion,
  type PricingSpec,
  type Rational,
} from "@gateway/kernel";
import {
  computePricingSyncDiff,
  fetchCommunityPricingCatalog,
  type CurrentPricingCatalogModel,
} from "@gateway/providers";
import type { Hono } from "hono";
import { z } from "zod";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import { getClientIp, parseJsonBody, writeAuditLog } from "../http.ts";
import {
  assertCurrenciesExistInTx,
  publishDisplayRateCardsInTx,
  resolveEffectiveFromInTx,
  type DisplayRateCardPublishSpec,
  type ModelLockRow,
} from "../lib/pricing-versions.ts";
import { requireAdminAuth } from "../middleware/org-guard.ts";
import { previewFormulaPricing } from "../pricing-formula-preview.ts";
import { simulatePricing } from "../pricing-simulator.ts";

const pricingSyncApplyExtendedSchema = pricingSyncApplyInputSchema
  .extend({
    allow_negative_margin: z.boolean().optional(),
  })
  .strict();

export function registerAdminPricingSyncRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  app.post("/admin/v1/pricing/simulate", requireAdminAuth, async (c) => {
    const input = await parseJsonBody(c, simulatePricingSchema);
    const result = await simulatePricing(deps.db, input);
    return c.json(result);
  });

  app.post("/admin/v1/pricing/formula/preview", requireAdminAuth, async (c) => {
    const input = await parseJsonBody(c, previewFormulaInputSchema);
    const result = await previewFormulaPricing(deps.db, input);
    return c.json(result);
  });

  app.post("/admin/v1/pricing/sync/preview", requireAdminAuth, async (c) => {
    const input = await parseJsonBody(c, pricingSyncPreviewInputSchema);
    const [parsed, decimalsMap, currentRows] = await Promise.all([
      fetchCommunityPricingCatalog(input.source, {
        catalogUrl: input.catalog_url,
        allowPrivate: deps.config.allowPrivateUpstream,
        privateCidrs: deps.config.privateUpstreamCidrs,
      }),
      loadCurrencyDecimalsMap(deps.db),
      deps.db<
        {
          model_id: string;
          public_id: string;
          rates: Partial<Record<Dimension, Rational>> | string | null;
          pricing_spec: PricingSpec | string | null;
        }[]
      >`
        SELECT
          m.id AS model_id,
          m.public_id,
          p.rates,
          p.pricing_spec
        FROM public.models m
        LEFT JOIN LATERAL (
          SELECT rates, pricing_spec
          FROM (
            SELECT rates, pricing_spec, effective_to
            FROM public.price_versions pv
            WHERE pv.model_id = m.id
              AND pv.operation = '*'
              AND pv.side = 'SUPPLIER'
              AND pv.currency = 'USD'
              AND pv.cancelled_at IS NULL
              AND pv.is_dedicated = false
              AND pv.effective_from <= now()
            ORDER BY pv.effective_from DESC, pv.version DESC, pv.id DESC
            LIMIT 1
          ) latest
          WHERE latest.effective_to IS NULL OR latest.effective_to > now()
        ) p ON true
      `,
    ]);

    const currentCatalog: CurrentPricingCatalogModel[] = currentRows.map((row) => ({
      model_id: row.model_id,
      public_id: row.public_id,
      supplier_rates_usd: extractDisplayRatesFromPriceVersion(
        row.rates,
        row.pricing_spec,
        "USD",
        decimalsMap,
      ),
    }));
    const preview = computePricingSyncDiff(parsed, currentCatalog, {
      markupBps: input.markup_bps,
      modelIds: input.model_ids,
    });
    return c.json(preview);
  });

  app.post("/admin/v1/pricing/sync/apply", requireAdminAuth, async (c) => {
    const auth = c.get("auth")!;
    const input = await parseJsonBody(c, pricingSyncApplyExtendedSchema);
    const allowNegativeMargin = input.allow_negative_margin === true;
    const ip = getClientIp(c);

    const synced = await deps.db.begin("isolation level read committed", async (tx) => {
      const effectiveFrom = await resolveEffectiveFromInTx(tx, input.effective_from);
      const needsPoints = input.entries.some(
        (entry) =>
          entry.customer_rates_points !== undefined && entry.customer_rates_points !== null,
      );
      await assertCurrenciesExistInTx(tx, needsPoints ? ["USD", "POINTS"] : ["USD"]);
      const decimalsMap = await loadCurrencyDecimalsMap(tx);

      const modelIds = [...new Set(input.entries.map((entry) => entry.model_id))].sort();
      const lockedModels = await tx<ModelLockRow[]>`
        SELECT id, public_id, context_window, max_output_tokens, kind
        FROM public.models
        WHERE id = ANY(${tx.array(modelIds, "UUID")})
        ORDER BY id ASC
        FOR UPDATE
      `;
      const lockedModelsById = new Map(lockedModels.map((m) => [m.id, m]));
      for (const id of modelIds) {
        if (!lockedModelsById.has(id)) {
          throw new GatewayError(404, "model_not_found", `Model not found: ${id}`);
        }
      }

      const cards: DisplayRateCardPublishSpec[] = [];
      for (const item of input.entries) {
        const model = lockedModelsById.get(item.model_id)!;
        cards.push(
          {
            model,
            side: "SUPPLIER",
            currency: "USD",
            displayRates: item.supplier_rates_usd,
          },
          {
            model,
            side: "CUSTOMER",
            currency: "USD",
            displayRates: item.customer_rates_usd,
          },
        );
        if (item.customer_rates_points !== undefined && item.customer_rates_points !== null) {
          cards.push({
            model,
            side: "CUSTOMER",
            currency: "POINTS",
            displayRates: item.customer_rates_points,
          });
        }
      }

      const allCreated = await publishDisplayRateCardsInTx(tx, {
        cards,
        decimalsMap,
        effectiveFrom,
        source: "SYNC",
        allowNegativeMargin,
        errorLabel: "Synced",
        fallbackErrorMessage: "Invalid synced rate card",
        resolveLifecycle: true,
      });
      const primaryEntries = allCreated.filter(
        (entry) => entry.side === "CUSTOMER" && entry.currency === "USD",
      );

      await writeAuditLog(tx, {
        actorUserId: auth.user.id,
        action: "pricing.sync_apply",
        targetType: "price_version",
        targetId: input.source,
        payload: {
          source: input.source,
          markup_bps: input.markup_bps,
          allow_negative_margin: allowNegativeMargin,
          applied_count: primaryEntries.length,
          price_versions_created: allCreated.length,
          model_ids: modelIds,
        },
        ip,
      });
      return { primaryEntries, allCreated };
    });

    await deps.invalidator.bumpConfigEpoch();
    return c.json({
      applied_count: synced.primaryEntries.length,
      entries: synced.primaryEntries,
      price_versions: synced.allCreated,
    });
  });
}
