import { capabilitiesForOperations, type Dimension, type Operation } from "@gateway/ai/values";
import type {
  PricingModifierMatchContract,
  PricingSpecContract,
  TimeWindowContract,
} from "@gateway/contracts";
import type { FxRateRow } from "@gateway/db";
import {
  atomRationalToDisplayRateString,
  compareRational,
  compileFormulaSpec,
  compileTimeWindow,
  hydrateModifierMatch,
  currencyDecimals as resolveCurrencyDecimals,
  DEFAULT_CURRENCY_DECIMALS,
  evaluateCompiledFormula,
  matchesCompiledTimeWindow,
  multiplyRational,
  perUnitRateToAtomRational,
  resolveFxRateFromRows,
  scaleMajorRationalToAtoms,
  scaleRationalByDecimalsDiff,
  subRational,
  type CurrencyDecimalsMap,
  type ExactRational,
  type FormulaSpec,
  type Rational,
} from "@gateway/kernel";
import { parseJsonField } from "../http.ts";

export type MarketplacePriceRow = {
  id: string;
  model_id: string | null;
  operation: string;
  currency: string;
  basis: "PROVIDER_USAGE" | "INPUT_CHARACTERS" | "REQUEST_COMPLETION";
  rates: Partial<Record<Dimension, Rational>> | string;
  ceilings: Partial<Record<Dimension, string>> | string;
  pricing_spec: PricingSpecContract | string;
  version: number;
  effective_from: string;
};

export type MarketplaceModifierRow = {
  id: string;
  name: string;
  layer: "PRODUCT" | "COMMERCIAL";
  kind: "MULTIPLIER" | "EXACT_RATE_CARD";
  stacking: "MULTIPLY" | "BEST_FOR_CUSTOMER" | "EXCLUSIVE";
  priority: number;
  time_windows: TimeWindowContract[] | string;
  match: PricingModifierMatchContract | string;
  multiplier_numerator: string | null;
  multiplier_denominator: string | null;
};

export type ParsedMarketplaceRateCard = {
  id: string;
  operation: string;
  currency: string;
  basis: "PROVIDER_USAGE" | "INPUT_CHARACTERS" | "REQUEST_COMPLETION";
  rates: Partial<Record<Dimension, Rational>>;
  ceilings: Partial<Record<Dimension, string>>;
  pricing_spec: PricingSpecContract;
  version: number;
  effective_from: string;
};

export type ParsedMarketplaceModifier = {
  id: string;
  name: string;
  layer: "PRODUCT" | "COMMERCIAL";
  kind: "MULTIPLIER" | "EXACT_RATE_CARD";
  stacking: "MULTIPLY" | "BEST_FOR_CUSTOMER" | "EXCLUSIVE";
  priority: number;
  time_windows: TimeWindowContract[];
  match: PricingModifierMatchContract;
  multiplier_numerator: string | null;
  multiplier_denominator: string | null;
  active_now: boolean;
};

export type MarketplaceDisplayRates = {
  currency: string;
  source_currency: string;
  fx_applied: boolean;
  fx_atom_rate?: { numerator: string; denominator: string };
  operation: string;
  basis: "PROVIDER_USAGE" | "INPUT_CHARACTERS" | "REQUEST_COMPLETION";
  pricing_mode: "STANDARD" | "FORMULA";
  rate_unit?: "per_1m_tokens";
  unit_label?: string;
  input?: string;
  output?: string;
  cache_read?: string;
  cache_write_5m?: string;
  cache_write_1h?: string;
  cache_write?: string;
  cache_write_12h?: string;
  reasoning?: string;
  image?: string;
  video_second?: string;
  audio_second?: string;
  character?: string;
  request?: string;
};

export function buildCurrencyDecimalsMapFromRows(
  rows: readonly { readonly code: string; readonly decimals: number | string }[],
): CurrencyDecimalsMap {
  const map: Record<string, number> = { ...DEFAULT_CURRENCY_DECIMALS };
  for (const row of rows) {
    const decimals = Number(row.decimals);
    if (Number.isInteger(decimals) && decimals >= 0 && decimals <= 18) {
      map[row.code] = decimals;
    }
  }
  return map;
}

function deriveLinearFormulaPerMillionPreview(input: {
  readonly formula: FormulaSpec;
  readonly operation: string;
  readonly sourceCurrency: string;
  readonly resolvedCurrency: string;
  readonly decimalsMap: CurrencyDecimalsMap;
  readonly fxAtomRate?: { readonly numerator: bigint; readonly denominator: bigint } | undefined;
}): { readonly input?: string; readonly output?: string } | null {
  try {
    const compiled = compileFormulaSpec(input.formula, "CUSTOMER");
    if (compiled.usesSupplierCost) return null;
    const refs = compiled.expr.referencedDimensions;
    if (!refs.includes("input_tokens") && !refs.includes("output_tokens")) return null;
    const runtimeContext = {
      model: "*",
      operation: (input.operation === "*" ? "chat" : input.operation) as Operation,
      service_tier: "standard",
      execution_mode: "SYNC" as const,
    };
    const evalAt = (inTok: number, outTok: number): ExactRational | null => {
      try {
        return evaluateCompiledFormula(compiled.expr, {
          usage: {
            input_tokens: String(inTok),
            output_tokens: String(outTok),
            requests: "1",
          },
          runtimeContext,
          estimatedInputTokens: Math.max(1, inTok),
          outputBound: Math.max(1, outTok),
        }).totalMajor;
      } catch {
        return null;
      }
    };
    const base = evalAt(0, 0);
    const p1k = evalAt(1_000, 0);
    const p1m = evalAt(1_000_000, 0);
    const c1k = evalAt(0, 1_000);
    const c1m = evalAt(0, 1_000_000);
    if (!base || !p1k || !p1m || !c1k || !c1m) return null;

    const toDisplay = (majorPer1M: ExactRational): string | undefined => {
      const atomRat = scaleMajorRationalToAtoms(
        majorPer1M,
        input.sourceCurrency,
        undefined,
        input.decimalsMap,
      );
      return atomRationalToDisplayRateString(
        {
          numerator: atomRat.numerator.toString(),
          denominator: atomRat.denominator.toString(),
        },
        {
          currency: input.resolvedCurrency,
          perMillion: false,
          decimalsMap: input.decimalsMap,
          fxAtomRate: input.fxAtomRate,
        },
      );
    };

    const thousand: ExactRational = { numerator: 1_000n, denominator: 1n };
    const pDelta1k = subRational(p1k, base);
    const pDelta1m = subRational(p1m, base);
    const cDelta1k = subRational(c1k, base);
    const cDelta1m = subRational(c1m, base);

    const out: { input?: string; output?: string } = {};
    if (
      pDelta1m.numerator > 0n &&
      compareRational(multiplyRational(pDelta1k, thousand), pDelta1m) === 0
    ) {
      const formatted = toDisplay(pDelta1m);
      if (formatted !== undefined) out.input = formatted;
    }
    if (
      cDelta1m.numerator > 0n &&
      compareRational(multiplyRational(cDelta1k, thousand), cDelta1m) === 0
    ) {
      const formatted = toDisplay(cDelta1m);
      if (formatted !== undefined) out.output = formatted;
    }
    return out.input !== undefined || out.output !== undefined ? out : null;
  } catch {
    return null;
  }
}

export function findMarketplaceAtomFx(
  sourceCurrency: string,
  targetCurrency: string,
  activeFxRows: readonly FxRateRow[],
  decimalsMap: CurrencyDecimalsMap,
): { numerator: bigint; denominator: bigint } | null {
  if (sourceCurrency === targetCurrency) return { numerator: 1n, denominator: 1n };
  const majorRate = resolveFxRateFromRows({
    fromCurrency: sourceCurrency,
    toCurrency: targetCurrency,
    fxRows: activeFxRows,
  });
  if (!majorRate) return null;
  return scaleRationalByDecimalsDiff(
    majorRate,
    resolveCurrencyDecimals(sourceCurrency, decimalsMap),
    resolveCurrencyDecimals(targetCurrency, decimalsMap),
  );
}

export function buildMarketplaceDisplayRates(
  cards: readonly {
    operation: string;
    currency: string;
    basis: "PROVIDER_USAGE" | "INPUT_CHARACTERS" | "REQUEST_COMPLETION";
    rates: Partial<Record<Dimension, Rational>>;
    pricing_spec: PricingSpecContract;
  }[],
  targetCurrency: string,
  activeFxRows: readonly FxRateRow[],
  decimalsMap: CurrencyDecimalsMap,
): MarketplaceDisplayRates | null {
  if (cards.length === 0) return null;
  const opRank = (op: string) => (op === "*" ? 0 : op === "chat" ? 1 : 2);
  const sorted = [...cards].sort((a, b) => opRank(a.operation) - opRank(b.operation));

  let selected = sorted.find((card) => card.currency === targetCurrency);
  let resolvedCurrency = targetCurrency;
  let fxAtomRate: { numerator: bigint; denominator: bigint } | undefined;

  if (!selected) {
    for (const card of sorted) {
      const fx = findMarketplaceAtomFx(card.currency, targetCurrency, activeFxRows, decimalsMap);
      if (fx) {
        selected = card;
        fxAtomRate = fx;
        break;
      }
    }
  }
  if (!selected) {
    selected = sorted.find((card) => card.currency === "USD") ?? sorted[0]!;
    resolvedCurrency = selected.currency;
  }

  const fmt = (rate: Rational | undefined, perMillion: boolean) =>
    atomRationalToDisplayRateString(rate, {
      currency: resolvedCurrency,
      perMillion,
      decimalsMap,
      fxAtomRate,
    });

  const rates = selected.rates;
  const spec = selected.pricing_spec;
  const firstMatrix = spec.matrix?.[0];
  const imgRate = rates.images ?? firstMatrix?.rates.images;
  const vidSecRate = rates.video_seconds ?? firstMatrix?.rates.video_seconds;
  const audSecRate = rates.audio_seconds ?? firstMatrix?.rates.audio_seconds;
  const isFormula = Boolean(spec.formula);
  const out: MarketplaceDisplayRates = {
    currency: resolvedCurrency,
    source_currency: selected.currency,
    fx_applied: resolvedCurrency !== selected.currency,
    ...(fxAtomRate
      ? {
          fx_atom_rate: {
            numerator: fxAtomRate.numerator.toString(),
            denominator: fxAtomRate.denominator.toString(),
          },
        }
      : {}),
    operation: selected.operation,
    basis: selected.basis,
    pricing_mode: isFormula ? "FORMULA" : "STANDARD",
  };
  if (isFormula && spec.formula) {
    const summary = spec.formula.display_summary;
    const convertSummaryAmount = (raw: string | undefined): string | undefined => {
      if (!raw) return undefined;
      if (!fxAtomRate) return raw;
      try {
        const unitRational = perUnitRateToAtomRational(raw, selected.currency, decimalsMap);
        return atomRationalToDisplayRateString(unitRational, {
          currency: resolvedCurrency,
          perMillion: false,
          decimalsMap,
          fxAtomRate,
        });
      } catch {
        return raw;
      }
    };
    const formulaInput = convertSummaryAmount(summary?.prompt);
    const formulaOutput = convertSummaryAmount(summary?.completion);
    if (summary?.unit_label) out.unit_label = summary.unit_label;
    if (formulaInput !== undefined || formulaOutput !== undefined) {
      if (formulaInput !== undefined) out.input = formulaInput;
      if (formulaOutput !== undefined) out.output = formulaOutput;
      if (!summary?.unit_label || /1m\s*token/i.test(summary.unit_label)) {
        out.rate_unit = "per_1m_tokens";
      }
      return out;
    }
    const derived = deriveLinearFormulaPerMillionPreview({
      formula: spec.formula as FormulaSpec,
      operation: selected.operation,
      sourceCurrency: selected.currency,
      resolvedCurrency,
      decimalsMap,
      fxAtomRate,
    });
    if (derived) {
      out.rate_unit = "per_1m_tokens";
      if (derived.input !== undefined) out.input = derived.input;
      if (derived.output !== undefined) out.output = derived.output;
    }
    return out;
  }
  const input = fmt(rates.input_tokens, true);
  const output = fmt(rates.output_tokens, true);
  const cacheRead = fmt(rates.cached_input_tokens, true);
  const cacheWrite5m = fmt(rates.cache_write_5m_tokens, true);
  const cacheWrite1h = fmt(rates.cache_write_1h_tokens, true);
  const cacheWrite = fmt(rates.cache_write_tokens, true);
  const cacheWrite12h = fmt(rates.cache_write_12h_tokens, true);
  const reasoning = fmt(spec.reasoning_rate, true);
  const image = fmt(imgRate, false);
  const videoSecond = fmt(vidSecRate, false);
  const audioSecond = fmt(audSecRate, false);
  const character = fmt(rates.characters, true);
  const request = fmt(rates.requests, false);
  if (
    input !== undefined ||
    output !== undefined ||
    cacheRead !== undefined ||
    cacheWrite5m !== undefined ||
    cacheWrite1h !== undefined ||
    cacheWrite !== undefined ||
    cacheWrite12h !== undefined ||
    reasoning !== undefined
  ) {
    out.rate_unit = "per_1m_tokens";
  }
  if (input !== undefined) out.input = input;
  if (output !== undefined) out.output = output;
  if (cacheRead !== undefined) out.cache_read = cacheRead;
  if (cacheWrite5m !== undefined) out.cache_write_5m = cacheWrite5m;
  if (cacheWrite1h !== undefined) out.cache_write_1h = cacheWrite1h;
  if (cacheWrite !== undefined) out.cache_write = cacheWrite;
  if (cacheWrite12h !== undefined) out.cache_write_12h = cacheWrite12h;
  if (reasoning !== undefined) out.reasoning = reasoning;
  if (image !== undefined) out.image = image;
  if (videoSecond !== undefined) out.video_second = videoSecond;
  if (audioSecond !== undefined) out.audio_second = audioSecond;
  if (character !== undefined) out.character = character;
  if (request !== undefined) out.request = request;
  return out;
}

export function modifierMatchesModelOperation(
  matchOperation: Operation | "*" | undefined,
  allowedOperations: readonly string[],
  capabilities: readonly string[],
  rateCards: readonly ParsedMarketplaceRateCard[],
): boolean {
  if (!matchOperation || matchOperation === "*") return true;
  if (allowedOperations.length > 0 && !allowedOperations.includes(matchOperation)) {
    return false;
  }
  const hasExactCard = rateCards.some((card) => card.operation === matchOperation);
  if (hasExactCard) return true;
  const hasWildcardCard = rateCards.some((card) => card.operation === "*");
  if (!hasWildcardCard) return false;
  const requiredCaps = capabilitiesForOperations([matchOperation]);
  return requiredCaps.length === 0 || requiredCaps.some((cap) => capabilities.includes(cap));
}

export function indexMarketplaceRateCards(priceRows: readonly MarketplacePriceRow[]): {
  readonly cardsByModelId: Map<string, ParsedMarketplaceRateCard[]>;
  readonly wildcardCards: ParsedMarketplaceRateCard[];
} {
  const cardsByModelId = new Map<string, ParsedMarketplaceRateCard[]>();
  const wildcardCards: ParsedMarketplaceRateCard[] = [];
  for (const row of priceRows) {
    const card: ParsedMarketplaceRateCard = {
      id: row.id,
      operation: row.operation,
      currency: row.currency,
      basis: row.basis,
      rates: parseJsonField(row.rates, {}),
      ceilings: parseJsonField(row.ceilings, {}),
      pricing_spec: parseJsonField(row.pricing_spec, {}),
      version: row.version,
      effective_from: row.effective_from,
    };
    if (row.model_id === null) {
      wildcardCards.push(card);
    } else {
      const list = cardsByModelId.get(row.model_id) ?? [];
      list.push(card);
      cardsByModelId.set(row.model_id, list);
    }
  }
  return { cardsByModelId, wildcardCards };
}

type CompiledMarketplaceTimeWindow = ReturnType<typeof compileTimeWindow>;

const MARKETPLACE_TIME_WINDOW_CACHE_MAX = 512;
const marketplaceTimeWindowCache = new Map<string, CompiledMarketplaceTimeWindow>();

function getCompiledMarketplaceTimeWindow(tw: TimeWindowContract): CompiledMarketplaceTimeWindow {
  const daysKey = tw.days_of_week ? tw.days_of_week.join(",") : "";
  const key = `${tw.timezone}|${tw.start_minute}|${tw.end_minute}|${daysKey}`;
  let compiled = marketplaceTimeWindowCache.get(key);
  if (!compiled) {
    if (marketplaceTimeWindowCache.size >= MARKETPLACE_TIME_WINDOW_CACHE_MAX) {
      marketplaceTimeWindowCache.clear();
    }
    compiled = compileTimeWindow({
      timezone: tw.timezone,
      start_minute: tw.start_minute,
      end_minute: tw.end_minute,
      ...(tw.days_of_week !== undefined ? { days_of_week: tw.days_of_week } : {}),
    });
    marketplaceTimeWindowCache.set(key, compiled);
  }
  return compiled;
}

export function parseMarketplaceModifiers(
  modifierRows: readonly MarketplaceModifierRow[],
  nowMs: number,
  modelsById: ReadonlyMap<string, { publicId: string }>,
): ParsedMarketplaceModifier[] {
  const modifiers: ParsedMarketplaceModifier[] = [];
  for (const row of modifierRows) {
    const match = hydrateModifierMatch(row.match, modelsById);
    if (!match) continue;
    const timeWindows = parseJsonField<TimeWindowContract[]>(row.time_windows, []);
    const activeNow = timeWindows.some((tw) =>
      matchesCompiledTimeWindow(nowMs, getCompiledMarketplaceTimeWindow(tw)),
    );
    modifiers.push({
      id: row.id,
      name: row.name,
      layer: row.layer,
      kind: row.kind,
      stacking: row.stacking,
      priority: row.priority,
      time_windows: timeWindows,
      match,
      multiplier_numerator: row.multiplier_numerator,
      multiplier_denominator: row.multiplier_denominator,
      active_now: activeNow,
    });
  }
  return modifiers;
}

export function buildMarketplaceCardFxMap(
  rateCards: readonly ParsedMarketplaceRateCard[],
  displayCurrency: string,
  activeFxRows: readonly FxRateRow[],
  decimalsMap: CurrencyDecimalsMap,
): Record<string, { numerator: string; denominator: string }> {
  const fxAtomRates: Record<string, { numerator: string; denominator: string }> = {};
  for (const card of rateCards) {
    if (fxAtomRates[card.currency]) continue;
    const fx = findMarketplaceAtomFx(card.currency, displayCurrency, activeFxRows, decimalsMap);
    if (fx) {
      fxAtomRates[card.currency] = {
        numerator: fx.numerator.toString(),
        denominator: fx.denominator.toString(),
      };
    }
  }
  return fxAtomRates;
}
