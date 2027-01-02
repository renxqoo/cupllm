import type { AttrValue, Dimension, Operation } from "@gateway/ai/values";
import { fillCeilings, formulaTokenDimensions } from "./ceilings.ts";
import type { CurrencyCode } from "../money.ts";
import type { CompiledRatingPlan } from "./compiler.ts";
import { cardSpecificity, isModifierActiveAt } from "./modifier-match.ts";
import type { ModifierMatch, PricingSide, PricingSpec, RateCard, Rational } from "./types.ts";

export type PricingModelSpec = {
  readonly id: string;
  readonly publicId: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
};

export type HydratablePriceVersionRow = {
  readonly id: string;
  readonly model_id: string | null;
  readonly operation: string;
  readonly side: PricingSide;
  readonly currency: string;
  readonly basis: "PROVIDER_USAGE" | "INPUT_CHARACTERS" | "REQUEST_COMPLETION";
  readonly rates: Partial<Record<Dimension, Rational>> | string;
  readonly ceilings: Partial<Record<Dimension, string>> | string;
  readonly pricing_spec: PricingSpec | string;
  readonly source_digest?: string | null | undefined;
};

export function parseJsonField<T>(raw: T | string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw;
}

export function backfillCardCeilings(
  card: RateCard,
  model?: { readonly contextWindow: number; readonly maxOutputTokens: number },
): RateCard {
  const needed = new Set<Dimension>();
  for (const dim of Object.keys(card.rates)) needed.add(dim as Dimension);
  if (card.progressive) {
    for (const dim of Object.keys(card.progressive)) needed.add(dim as Dimension);
  }
  if (card.cliff) {
    for (const dim of card.cliff.driver) needed.add(dim);
    for (const tier of card.cliff.tiers) {
      for (const dim of Object.keys(tier.rates)) needed.add(dim as Dimension);
      if (tier.reasoning_rate) needed.add("output_tokens");
    }
  }
  if (card.matrix) {
    for (const entry of card.matrix) {
      for (const dim of Object.keys(entry.rates)) needed.add(dim as Dimension);
      if (entry.reasoning_rate) needed.add("output_tokens");
    }
  }
  if (card.reasoning_rate) needed.add("output_tokens");
  if (card.formula) for (const dim of formulaTokenDimensions(card.ceilings)) needed.add(dim);
  if (card.basis === "REQUEST_COMPLETION") needed.add("requests");
  if (card.basis === "INPUT_CHARACTERS") needed.add("characters");

  const ceilings = fillCeilings(card.ceilings, needed, model);
  return ceilings === card.ceilings ? card : { ...card, ceilings };
}

export function hydrateRateCard(
  row: HydratablePriceVersionRow,
  modelsById: ReadonlyMap<string, PricingModelSpec>,
): RateCard | null {
  const model = row.model_id ? modelsById.get(row.model_id) : undefined;
  if (row.model_id !== null && !model) return null;
  const rates = parseJsonField<Partial<Record<Dimension, Rational>>>(row.rates, {});
  const ceilings = parseJsonField<Partial<Record<Dimension, string>>>(row.ceilings, {});
  const spec = parseJsonField<PricingSpec>(row.pricing_spec, {});
  const card: RateCard = {
    id: row.id,
    side: row.side,
    currency: row.currency,
    basis: row.basis,
    model: model ? model.publicId : "*",
    operation: row.operation as Operation | "*",
    rates,
    ceilings,
    ...(spec.media_pricing !== undefined ? { media_pricing: spec.media_pricing } : {}),
    ...(spec.quantizers !== undefined ? { quantizers: spec.quantizers } : {}),
    ...(spec.cliff !== undefined ? { cliff: spec.cliff } : {}),
    ...(spec.progressive !== undefined ? { progressive: spec.progressive } : {}),
    ...(spec.matrix !== undefined ? { matrix: spec.matrix } : {}),
    ...(spec.reasoning_rate !== undefined ? { reasoning_rate: spec.reasoning_rate } : {}),
    ...(spec.min_charge_atoms !== undefined ? { min_charge_atoms: spec.min_charge_atoms } : {}),
    ...(spec.max_charge_atoms !== undefined ? { max_charge_atoms: spec.max_charge_atoms } : {}),
    ...(spec.formula !== undefined ? { formula: spec.formula } : {}),
  };
  return backfillCardCeilings(card, model);
}

export function hydrateModifierMatch(
  stored: Record<string, unknown> | string,
  modelsById?: ReadonlyMap<string, Pick<PricingModelSpec, "publicId">>,
): ModifierMatch | null {
  const raw = parseJsonField<Record<string, unknown> | null>(stored, null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const match: ModifierMatch = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "attrs") {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const attrs: Record<string, AttrValue> = Object.create(null);
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!k || k === "__proto__" || k === "constructor" || k === "prototype") return null;
        if (
          typeof v !== "string" &&
          typeof v !== "boolean" &&
          !(typeof v === "number" && Number.isFinite(v))
        )
          return null;
        attrs[k] = v;
      }
      if (Object.keys(attrs).length) match.attrs = { ...attrs };
      continue;
    }
    if (typeof value !== "string" || !value) return null;
    switch (key) {
      case "side":
        if (value !== "CUSTOMER" && value !== "SUPPLIER") return null;
        match.side = value;
        break;
      case "execution_mode":
        if (value !== "SYNC" && value !== "BATCH") return null;
        match.execution_mode = value;
        break;
      case "model_id":
      case "model": {
        if (match.model !== undefined) return null;
        const model = key === "model" ? value : modelsById?.get(value)?.publicId;
        if (!model) return null;
        match.model = model;
        break;
      }
      case "billing_account_id":
      case "organization_id":
        if (match.billing_account_id !== undefined) return null;
        match.billing_account_id = value;
        break;
      case "operation":
        match.operation = value as Operation | "*";
        break;
      case "currency":
      case "service_tier":
      case "region":
      case "customer_group_id":
      case "channel_id":
      case "upstream_account_id":
        match[key] = value;
        break;
      default:
        return null;
    }
  }
  return match;
}

export function orgOverridePriority(modelId: string | null, operation: string): number {
  const exactModel = modelId !== null;
  const exactOp = Boolean(operation && operation !== "*");
  if (exactModel && exactOp) return -400;
  if (exactModel) return -300;
  if (exactOp) return -200;
  return -100;
}

export function resolveNativeSupplierCurrency(
  plan: CompiledRatingPlan,
  modelPublicId: string,
  operation: Operation,
  channelId?: string,
  ratedAtMs?: number,
): CurrencyCode {
  if (channelId) {
    const channelLower = channelId.toLowerCase();
    const modLists = [
      plan.modifiersBySideModel.SUPPLIER.get(modelPublicId),
      plan.wildcardModifiersBySide.SUPPLIER,
    ];
    let bestModPriority = Number.POSITIVE_INFINITY;
    let bestModCurrency: CurrencyCode | null = null;
    for (const list of modLists) {
      if (!list) continue;
      for (const mod of list) {
        if (mod.raw.kind !== "EXACT_RATE_CARD" || !mod.raw.rate_card) continue;
        if (ratedAtMs !== undefined && !isModifierActiveAt(mod, ratedAtMs)) continue;
        const m = mod.raw.match;
        if (m.channel_id?.toLowerCase() !== channelLower) continue;
        if (m.operation !== undefined && m.operation !== "*" && m.operation !== operation) continue;
        if (mod.raw.priority < bestModPriority) {
          bestModPriority = mod.raw.priority;
          bestModCurrency = mod.raw.rate_card.currency;
        }
      }
    }
    if (bestModCurrency) return bestModCurrency;
  }

  let bestSpec = 99;
  let bestCurrency: CurrencyCode | null = null;
  const inspect = (cards: readonly RateCard[] | undefined) => {
    if (!cards) return;
    for (const card of cards) {
      const spec = cardSpecificity(card, modelPublicId, operation);
      if (spec === 99) continue;
      if (spec < bestSpec) {
        bestSpec = spec;
        bestCurrency = card.currency;
      } else if (spec === bestSpec && card.currency === "USD") {
        bestCurrency = "USD";
      }
    }
  };
  inspect(plan.cardsBySideModel.SUPPLIER.get(modelPublicId));
  inspect(plan.wildcardCardsBySide.SUPPLIER);
  return bestCurrency ?? "USD";
}
