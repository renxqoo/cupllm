import { normalizeModelCapabilities } from "@gateway/ai/values";
import { currencySchema, GatewayError, type CurrencyView } from "@gateway/contracts";
import type { FxRateRow } from "@gateway/db";
import type { Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import { TS_ISO_FMT } from "../http.ts";
import {
  buildCurrencyDecimalsMapFromRows,
  buildMarketplaceCardFxMap,
  buildMarketplaceDisplayRates,
  indexMarketplaceRateCards,
  modifierMatchesModelOperation,
  parseMarketplaceModifiers,
  type MarketplaceDisplayRates,
  type MarketplaceModifierRow,
  type MarketplacePriceRow,
} from "../lib/marketplace-pricing.ts";
import { readDefaultSettlementCurrency } from "../org-provisioning.ts";

export { buildMarketplaceDisplayRates, normalizeModelCapabilities, type MarketplaceDisplayRates };

type MarketplaceModelRow = {
  id: string;
  public_id: string;
  display_name: string;
  provider_family: string;
  capabilities: string[] | null;
  allowed_operations?: string[] | null | undefined;
  context_window: number;
  max_output_tokens: number;
  enabled: boolean;
  created_at: string;
  route_count: string;
};

const MARKETPLACE_CACHE_TTL_MS = 15_000;
const MARKETPLACE_CACHE_MAX_ENTRIES = 128;

type MarketplacePayload = {
  readonly items: {
    readonly id: string;
    readonly public_id: string;
    readonly display_name: string;
    readonly provider_family: string;
    readonly capabilities: string[];
    readonly context_window: number;
    readonly max_output_tokens: number;
    readonly enabled: boolean;
    readonly created_at: string;
    readonly available_routes: number;
    readonly pricing: {
      readonly display_currency: string;
      readonly customer_rates: MarketplaceDisplayRates | null;
      readonly rate_cards: ReturnType<typeof indexMarketplaceRateCards>["wildcardCards"];
      readonly fx_atom_rates: Record<string, { numerator: string; denominator: string }>;
      readonly time_window_modifiers: ReturnType<typeof parseMarketplaceModifiers>;
    } | null;
  }[];
  readonly currencies: CurrencyView[];
  readonly display_currency: string;
};

type MarketplaceCacheEntry = {
  readonly epoch: number;
  readonly expiresAtMs: number;
  readonly payload: MarketplacePayload;
};

async function loadMarketplacePayload(
  deps: ConsoleDeps,
  requestedCurrency: string | null,
  capabilityFilter: string | undefined,
): Promise<{ readonly payload: MarketplacePayload; readonly hasModifiers: boolean }> {
  const [modelRows, priceRows, modifierRows, allCurrencyRows, activeFxRows, defaultCurrency] =
    await Promise.all([
      deps.db<MarketplaceModelRow[]>`
        SELECT
          m.id,
          m.public_id,
          m.display_name,
          m.provider_family,
          m.capabilities,
          m.allowed_operations,
          m.context_window,
          m.max_output_tokens,
          m.enabled,
          to_char(m.created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at,
          coalesce(r.route_count, 0)::text AS route_count
        FROM public.models m
        LEFT JOIN LATERAL (
          SELECT count(*)::bigint AS route_count
          FROM public.model_routes mr
          JOIN public.channels ch ON ch.id = mr.channel_id AND ch.enabled = true
          WHERE mr.model_id = m.id AND mr.enabled = true
        ) r ON true
        WHERE m.enabled = true AND m.kind = 'model'
        ORDER BY m.public_id ASC
      `,
      deps.db<MarketplacePriceRow[]>`
        SELECT
          id,
          model_id,
          operation,
          currency,
          basis,
          rates,
          ceilings,
          pricing_spec,
          version,
          effective_from
        FROM (
          SELECT DISTINCT ON (model_id, operation, currency)
            id,
            model_id,
            operation,
            currency,
            basis,
            rates,
            ceilings,
            pricing_spec,
            version,
            to_char(effective_from AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS effective_from,
            effective_to
          FROM public.price_versions
          WHERE side = 'CUSTOMER'
            AND cancelled_at IS NULL
            AND is_dedicated = false
            AND effective_from <= now()
          ORDER BY model_id NULLS FIRST, operation, currency, effective_from DESC, version DESC, id DESC
        ) latest
        WHERE latest.effective_to IS NULL OR latest.effective_to > now()
      `,
      deps.db<MarketplaceModifierRow[]>`
        SELECT
          id,
          name,
          layer,
          kind,
          stacking,
          priority,
          time_windows,
          match,
          multiplier_numerator::text,
          multiplier_denominator::text
        FROM public.pricing_modifiers
        WHERE enabled = true
          AND jsonb_array_length(time_windows) > 0
          AND (effective_from IS NULL OR effective_from <= now())
          AND (effective_to IS NULL OR effective_to > now())
          AND (match ->> 'organization_id') IS NULL
          AND (match ->> 'billing_account_id') IS NULL
          AND (match ->> 'customer_group_id') IS NULL
          AND ((match ->> 'side') IS NULL OR (match ->> 'side') = 'CUSTOMER')
        ORDER BY priority ASC, id ASC
      `,
      deps.db<CurrencyView[]>`
        SELECT
          code,
          name,
          symbol,
          decimals,
          minor_digits,
          kind,
          settlement_enabled,
          fiat_payment_enabled,
          to_char(created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at
        FROM public.currencies
        ORDER BY code ASC
      `,
      deps.db<FxRateRow[]>`
        SELECT
          id, base_currency, quote_currency,
          rate_numerator::text, rate_denominator::text,
          to_char(effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS effective_from,
          to_char(effective_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS effective_to
        FROM public.fx_rate_versions
        WHERE cancelled_at IS NULL
          AND effective_from <= now()
          AND (effective_to IS NULL OR effective_to > now())
        ORDER BY effective_from DESC, id ASC
      `,
      requestedCurrency ? Promise.resolve(null) : readDefaultSettlementCurrency(deps.db),
    ]);

  const currencyRows = allCurrencyRows.filter(
    (cur) => cur.settlement_enabled || cur.fiat_payment_enabled,
  );
  const decimalsMap = buildCurrencyDecimalsMapFromRows(allCurrencyRows);

  let displayCurrency: string;
  if (requestedCurrency) {
    if (!allCurrencyRows.some((cur) => cur.code === requestedCurrency)) {
      throw new GatewayError(400, "currency_not_found", `Currency not found: ${requestedCurrency}`);
    }
    displayCurrency = requestedCurrency;
  } else {
    displayCurrency = defaultCurrency ?? "USD";
  }

  const { cardsByModelId, wildcardCards } = indexMarketplaceRateCards(priceRows);
  const parsedModifiers = parseMarketplaceModifiers(
    modifierRows,
    Date.now(),
    new Map(modelRows.map((model) => [model.id, { publicId: model.public_id }])),
  );

  const items = modelRows
    .map((row) => {
      const modelCards = cardsByModelId.get(row.id) ?? [];
      const rateCards = modelCards.length > 0 ? modelCards : wildcardCards;
      const capabilities = normalizeModelCapabilities(row.capabilities);
      const allowedOperations = Array.isArray(row.allowed_operations) ? row.allowed_operations : [];
      const customerRates = buildMarketplaceDisplayRates(
        rateCards,
        displayCurrency,
        activeFxRows,
        decimalsMap,
      );
      const effectiveCurrency = customerRates?.currency ?? displayCurrency;
      const timeWindowModifiers = parsedModifiers.filter(
        (mod) =>
          (!mod.match.model || mod.match.model === "*" || mod.match.model === row.public_id) &&
          (!mod.match.currency || mod.match.currency === effectiveCurrency) &&
          modifierMatchesModelOperation(
            mod.match.operation,
            allowedOperations,
            capabilities,
            rateCards,
          ),
      );
      return {
        id: row.id,
        public_id: row.public_id,
        display_name: row.display_name,
        provider_family: row.provider_family,
        capabilities,
        context_window: row.context_window,
        max_output_tokens: row.max_output_tokens,
        enabled: row.enabled,
        created_at: row.created_at,
        available_routes: Number(row.route_count),
        pricing:
          rateCards.length > 0
            ? {
                display_currency: displayCurrency,
                customer_rates: customerRates,
                rate_cards: rateCards,
                fx_atom_rates: buildMarketplaceCardFxMap(
                  rateCards,
                  displayCurrency,
                  activeFxRows,
                  decimalsMap,
                ),
                time_window_modifiers: timeWindowModifiers,
              }
            : null,
      };
    })
    .filter((item) => !capabilityFilter || item.capabilities.includes(capabilityFilter));

  return {
    payload: { items, currencies: currencyRows, display_currency: displayCurrency },
    hasModifiers: parsedModifiers.length > 0,
  };
}

export function registerClientMarketplaceRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  const responseCache = new Map<string, MarketplaceCacheEntry>();
  const inFlight = new Map<string, Promise<MarketplacePayload>>();

  app.get("/api/v1/models", async (c) => {
    const capabilityFilter = c.req.query("capability")?.trim();
    const requestedCurrencyRaw = c.req.query("currency")?.trim().toUpperCase();
    let requestedCurrency: string | null = null;
    if (requestedCurrencyRaw) {
      const parsed = currencySchema.safeParse(requestedCurrencyRaw);
      if (!parsed.success) {
        throw new GatewayError(
          400,
          "currency_not_found",
          `Currency not found: ${requestedCurrencyRaw}`,
        );
      }
      requestedCurrency = parsed.data;
    }

    let configEpoch: number | null = null;
    if (typeof deps.quotaGuard?.getConfigEpoch === "function") {
      try {
        const ep = await deps.quotaGuard.getConfigEpoch();
        if (Number.isFinite(ep)) configEpoch = ep;
      } catch {
        configEpoch = null;
      }
    }

    const queryKey = `${requestedCurrency ?? ""}|${capabilityFilter ?? ""}`;
    const cacheKey = configEpoch !== null ? `${configEpoch}|${queryKey}` : `nocache|${queryKey}`;
    const nowMs = Date.now();
    if (configEpoch !== null) {
      const cached = responseCache.get(cacheKey);
      if (cached && cached.expiresAtMs > nowMs) {
        return c.json(cached.payload);
      }
      if (cached) responseCache.delete(cacheKey);
    }

    let pending = inFlight.get(cacheKey);
    if (!pending) {
      const activeEpoch = configEpoch;
      pending = loadMarketplacePayload(deps, requestedCurrency, capabilityFilter)
        .then(({ payload, hasModifiers }) => {
          if (activeEpoch !== null) {
            const completedMs = Date.now();
            const baseExpiry = completedMs + MARKETPLACE_CACHE_TTL_MS;
            const expiresAtMs = hasModifiers
              ? Math.min(baseExpiry, (Math.floor(completedMs / 60_000) + 1) * 60_000)
              : baseExpiry;
            for (const [key, entry] of responseCache) {
              if (entry.epoch !== activeEpoch || entry.expiresAtMs <= completedMs) {
                responseCache.delete(key);
              }
            }
            while (responseCache.size >= MARKETPLACE_CACHE_MAX_ENTRIES) {
              const oldestKey = responseCache.keys().next().value;
              if (oldestKey === undefined) break;
              responseCache.delete(oldestKey);
            }
            responseCache.set(cacheKey, { epoch: activeEpoch, expiresAtMs, payload });
          }
          return payload;
        })
        .finally(() => {
          if (inFlight.get(cacheKey) === pending) {
            inFlight.delete(cacheKey);
          }
        });
      inFlight.set(cacheKey, pending);
    }

    return c.json(await pending);
  });
}
