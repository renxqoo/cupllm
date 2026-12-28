import type { AttrValue } from "@gateway/ai/values";
import type {
  CompiledRatingPlan,
  CompiledSnapshot,
  CurrencyDecimalsMap,
  RateCard,
} from "@gateway/kernel";

const MAX_PLAN_CACHE_ENTRIES = 4096;

export type PlanResolutionCache = {
  readonly targetedOrgIds: Set<string>;
  readonly targetedGroupIds: Set<string>;
  readonly targetedChannelIds: Set<string>;
  readonly targetedUpstreamAccountIds: Set<string>;
  readonly characterPricingModels: ReadonlySet<string>;
  readonly hasWildcardCharacterPricing: boolean;
  readonly hasExecutionModeModifiers: boolean;
  readonly hasServiceTierModifiers: boolean;
  readonly hasRegionModifiers: boolean;
  readonly hasAttrsOrMatrix: boolean;
  readonly hasNonUsdSupplierCards: boolean;
  readonly hasTimeWindows: boolean;
  readonly exactTransitionsMs: readonly number[];
  readonly customer: Map<string, CompiledSnapshot | null>;
  readonly supplier: Map<string, CompiledSnapshot | null>;
  readonly routeRank: Map<string, bigint | null>;
};

export function accountPricingKey(cache: PlanResolutionCache, id: string | undefined): string {
  if (!id || !cache.targetedUpstreamAccountIds.size) return "";
  const key = id.toLowerCase();
  return cache.targetedUpstreamAccountIds.has(key) ? key : "";
}

const planResolutionCaches = new WeakMap<CompiledRatingPlan, PlanResolutionCache>();

function cardUsesCharacters(card: RateCard): boolean {
  if (card.basis === "INPUT_CHARACTERS" || card.formula !== undefined) return true;
  if (card.rates.characters !== undefined) return true;
  if (card.progressive?.characters !== undefined) return true;
  if (card.cliff?.tiers.some((tier) => tier.rates.characters !== undefined)) return true;
  if (card.matrix?.some((entry) => entry.rates.characters !== undefined)) return true;
  return false;
}

export function planUsesCharacterPricing(plan: CompiledRatingPlan, modelPublicId: string): boolean {
  const cache = getPlanResolutionCache(plan);
  return cache.hasWildcardCharacterPricing || cache.characterPricingModels.has(modelPublicId);
}

export function getPlanResolutionCache(plan: CompiledRatingPlan): PlanResolutionCache {
  let cached = planResolutionCaches.get(plan);
  if (cached) return cached;
  const targetedOrgIds = new Set<string>();
  const targetedGroupIds = new Set<string>();
  const targetedChannelIds = new Set<string>();
  const targetedUpstreamAccountIds = new Set<string>();
  const characterPricingModels = new Set<string>();
  const transitionSet = new Set<number>();
  let hasWildcardCharacterPricing = false;
  let hasExecutionModeModifiers = false;
  let hasServiceTierModifiers = false;
  let hasRegionModifiers = false;
  let hasAttrsOrMatrix = false;
  let hasNonUsdSupplierCards = false;
  let hasTimeWindows = false;

  const markCharacterCard = (card: RateCard, fallbackModel?: string) => {
    if (!cardUsesCharacters(card)) return;
    const targetModel = fallbackModel ?? card.model;
    if (!targetModel || targetModel === "*") {
      hasWildcardCharacterPricing = true;
    } else {
      characterPricingModels.add(targetModel);
    }
  };

  const inspectCards = (cards: readonly RateCard[]) => {
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i]!;
      if (card.matrix && card.matrix.length > 0) hasAttrsOrMatrix = true;
      if (card.formula !== undefined) {
        hasExecutionModeModifiers = true;
        hasServiceTierModifiers = true;
        hasRegionModifiers = true;
        hasAttrsOrMatrix = true;
      }
      if (card.side === "SUPPLIER" && card.currency !== "USD") hasNonUsdSupplierCards = true;
      markCharacterCard(card);
    }
  };
  for (const list of plan.cardsBySideModel.CUSTOMER.values()) inspectCards(list);
  inspectCards(plan.wildcardCardsBySide.CUSTOMER);
  for (const list of plan.cardsBySideModel.SUPPLIER.values()) inspectCards(list);
  inspectCards(plan.wildcardCardsBySide.SUPPLIER);

  const inspectMods = (mods: readonly (typeof plan.wildcardModifiersBySide.CUSTOMER)[number][]) => {
    for (let i = 0; i < mods.length; i++) {
      const mod = mods[i]!;
      const m = mod.raw.match;
      if (m.billing_account_id) targetedOrgIds.add(m.billing_account_id.toLowerCase());
      if (m.customer_group_id) targetedGroupIds.add(m.customer_group_id);
      if (m.channel_id) targetedChannelIds.add(m.channel_id.toLowerCase());
      if (m.upstream_account_id) {
        targetedUpstreamAccountIds.add(m.upstream_account_id.toLowerCase());
      }
      if (m.execution_mode !== undefined) hasExecutionModeModifiers = true;
      if (m.service_tier !== undefined) hasServiceTierModifiers = true;
      if (m.region !== undefined) hasRegionModifiers = true;
      if (mod.attrEntries.length > 0) hasAttrsOrMatrix = true;
      if (mod.raw.rate_card?.matrix && mod.raw.rate_card.matrix.length > 0) hasAttrsOrMatrix = true;
      if (mod.raw.rate_card?.formula !== undefined) {
        hasExecutionModeModifiers = true;
        hasServiceTierModifiers = true;
        hasRegionModifiers = true;
        hasAttrsOrMatrix = true;
      }
      if (mod.raw.rate_card) {
        markCharacterCard(mod.raw.rate_card, m.model);
      }
      if (
        mod.raw.rate_card &&
        mod.raw.rate_card.side === "SUPPLIER" &&
        mod.raw.rate_card.currency !== "USD"
      ) {
        hasNonUsdSupplierCards = true;
      }
      if (mod.timeWindows.length > 0) hasTimeWindows = true;
      if (mod.fromMs !== null) transitionSet.add(mod.fromMs);
      if (mod.toMs !== null) transitionSet.add(mod.toMs);
    }
  };
  for (const list of plan.modifiersBySideModel.CUSTOMER.values()) inspectMods(list);
  inspectMods(plan.wildcardModifiersBySide.CUSTOMER);
  for (const list of plan.modifiersBySideModel.SUPPLIER.values()) inspectMods(list);
  inspectMods(plan.wildcardModifiersBySide.SUPPLIER);

  for (const fxList of plan.fxByQuote.values()) {
    for (let i = 0; i < fxList.length; i++) {
      const fx = fxList[i]!;
      if (fx.fromMs !== null) transitionSet.add(fx.fromMs);
      if (fx.toMs !== null) transitionSet.add(fx.toMs);
    }
  }

  cached = {
    targetedOrgIds,
    targetedGroupIds,
    targetedChannelIds,
    targetedUpstreamAccountIds,
    characterPricingModels,
    hasWildcardCharacterPricing,
    hasExecutionModeModifiers,
    hasServiceTierModifiers,
    hasRegionModifiers,
    hasAttrsOrMatrix,
    hasNonUsdSupplierCards,
    hasTimeWindows,
    exactTransitionsMs: [...transitionSet].sort((a, b) => a - b),
    customer: new Map(),
    supplier: new Map(),
    routeRank: new Map(),
  };
  planResolutionCaches.set(plan, cached);
  return cached;
}

export function computeTimeCacheKey(
  cache: PlanResolutionCache,
  ratedAtIso: string,
  ratedAtMsOverride?: number,
): string | null {
  if (!cache.hasTimeWindows && cache.exactTransitionsMs.length === 0) return "";
  const ms = ratedAtMsOverride ?? Date.parse(ratedAtIso);
  if (!Number.isFinite(ms)) return null;
  let epoch = 0;
  const transitions = cache.exactTransitionsMs;
  while (epoch < transitions.length && transitions[epoch]! <= ms) epoch++;
  const minuteBucket = cache.hasTimeWindows ? Math.floor(ms / 60_000) : 0;
  return `${epoch}:${minuteBucket}`;
}

export function serializeAttrsCacheKey(attrs: Record<string, AttrValue> | undefined): string {
  if (!attrs) return "";
  const keys = Object.keys(attrs);
  if (keys.length === 0) return "";
  if (keys.length === 1) {
    const k = keys[0]!;
    const v = attrs[k];
    return `${k}=${typeof v}:${String(v)}`;
  }
  keys.sort();
  let out = "";
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const v = attrs[k];
    if (i > 0) out += "\x1f";
    out += `${k}=${typeof v}:${String(v)}`;
  }
  return out;
}

export function serializeDecimalsCacheKey(decimals: CurrencyDecimalsMap | undefined): string {
  if (!decimals) return "";
  const keys = Object.keys(decimals);
  if (keys.length === 0) return "";
  keys.sort();
  let out = "";
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (i > 0) out += ",";
    out += `${k}:${decimals[k]}`;
  }
  return out;
}

export function putBounded<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.size >= MAX_PLAN_CACHE_ENTRIES) map.clear();
  map.set(key, value);
}
