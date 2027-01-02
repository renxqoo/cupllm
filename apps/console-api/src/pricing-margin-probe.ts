import type { Dimension, Operation, Usage } from "@gateway/ai/values";
import { loadCompiledPricingPlan, type LoadedCompiledPricingPlan } from "@gateway/db";
import {
  compileFormulaSpec,
  compileSnapshot,
  convertAtomsWithFx,
  currencyDecimals as resolveCurrencyDecimals,
  DomainError,
  evaluateCompiledSnapshotInternal,
  evaluateMargin,
  findActiveFx,
  normalizeUsageForSnapshot,
  resolveNativeSupplierCurrency,
  resolvePricingSnapshot,
  resolvePricingSnapshotForCard,
  type CompiledRatingPlan,
  type CompiledSnapshot,
  type CurrencyCode,
  type CurrencyDecimalsMap,
  type MarginEvaluation,
  type RateCard,
} from "@gateway/kernel";
import type { SQL } from "bun";

export function computeSupplierUsdAtoms(input: {
  readonly plan: CompiledRatingPlan;
  readonly supplierCurrency: CurrencyCode;
  readonly supplierAtoms: bigint;
  readonly ratedAtMs: number;
  readonly currencyDecimals: CurrencyDecimalsMap;
}): bigint | null {
  if (input.supplierCurrency === "USD") return input.supplierAtoms;
  const fx = findActiveFx(input.plan, input.supplierCurrency, "USD", input.ratedAtMs);
  if (!fx) return null;
  return convertAtomsWithFx({
    atoms: input.supplierAtoms,
    rateNumerator: fx.rate.numerator,
    rateDenominator: fx.rate.denominator,
    baseDecimals: resolveCurrencyDecimals(input.supplierCurrency, input.currencyDecimals),
    quoteDecimals: resolveCurrencyDecimals("USD", input.currencyDecimals),
    rounding: "ceil",
  });
}

export function inferProbeOperationFromDimensions(
  operation: Operation | "*" | undefined,
  dimensions: Iterable<string>,
): Operation {
  if (operation && operation !== "*") return operation;
  const dims = new Set<string>(dimensions);
  if (dims.has("images")) return "images";
  if (dims.has("video_seconds") || dims.has("video_ms")) return "videos";
  if (dims.has("characters") || dims.has("audio_seconds") || dims.has("audio_ms")) return "speech";
  if (dims.has("search_units")) return "rerank";
  return "chat";
}

export function inferProbeOperation(card: RateCard): Operation {
  if (card.operation && card.operation !== "*") return card.operation;
  const dims = new Set<string>(Object.keys(card.rates));
  if (card.matrix) {
    for (const entry of card.matrix) {
      for (const dim of Object.keys(entry.rates)) dims.add(dim);
    }
  }
  if (card.formula) {
    try {
      for (const dim of compileFormulaSpec(card.formula, card.side).expr.referencedDimensions) {
        dims.add(dim);
      }
    } catch {
      void 0;
    }
  }
  return inferProbeOperationFromDimensions(card.operation ?? "*", dims);
}

function buildMarginProbes(
  customerCompiled: CompiledSnapshot,
  supplierCompiled: CompiledSnapshot,
): { usages: Usage[]; inputCharacters?: string } {
  if (
    customerCompiled.snapshot.basis === "REQUEST_COMPLETION" ||
    supplierCompiled.snapshot.basis === "REQUEST_COMPLETION"
  ) {
    return { usages: [{ requests: "1" }] };
  }
  if (
    customerCompiled.snapshot.basis === "INPUT_CHARACTERS" ||
    supplierCompiled.snapshot.basis === "INPUT_CHARACTERS"
  ) {
    return { usages: [{ characters: "10000" }], inputCharacters: "10000" };
  }
  const dims = new Set<Dimension>([
    ...customerCompiled.card.activeDimensions,
    ...supplierCompiled.card.activeDimensions,
    ...(customerCompiled.card.cliff?.driver ?? []),
    ...(supplierCompiled.card.cliff?.driver ?? []),
  ]);
  const usage: Usage = {};
  for (const dim of dims) {
    switch (dim) {
      case "cache_write_tokens":
      case "cache_write_5m_tokens":
      case "cache_write_1h_tokens":
      case "cache_write_12h_tokens":
        usage.cache_write_tokens = "1000";
        break;
      case "input_tokens":
        usage.input_tokens = "100000";
        break;
      case "cached_input_tokens":
        usage.cached_input_tokens = "50000";
        break;
      case "output_tokens":
        usage.output_tokens = "25000";
        break;
      case "images":
        usage.images = "1";
        break;
      case "video_seconds":
        usage.video_seconds = "10";
        break;
      case "audio_seconds":
        usage.audio_seconds = "60";
        break;
      case "audio_ms":
      case "video_ms":
      case "music_ms":
        usage[dim] = "60000";
        break;
      case "characters":
        usage.characters = "10000";
        break;
      case "requests":
        usage.requests = "1";
        break;
      default:
        usage[dim] = "1000";
        break;
    }
  }
  if (Object.keys(usage).length === 0) {
    usage.input_tokens = "100000";
    usage.output_tokens = "25000";
  }
  if (!usage.cache_write_tokens) return { usages: [usage] };
  const split = dims.has("cache_write_5m_tokens") || dims.has("cache_write_1h_tokens");
  const usages: Usage[] = split
    ? [
        { ...usage, cache_write_5m_tokens: "1000", cache_write_1h_tokens: "0" },
        { ...usage, cache_write_5m_tokens: "0", cache_write_1h_tokens: "1000" },
      ]
    : [usage];
  if (split || dims.has("cache_write_12h_tokens"))
    usages.push({ ...usage, cache_write_12h_tokens: "1000" });
  return { usages };
}

export function overlayRateCardInCompiledPlan(plan: CompiledRatingPlan, card: RateCard): void {
  const cardOp = card.operation ?? "*";
  if (!card.model || card.model === "*") {
    const list = plan.wildcardCardsBySide[card.side];
    const idx = list.findIndex(
      (existing) => (existing.operation ?? "*") === cardOp && existing.currency === card.currency,
    );
    if (idx >= 0) list[idx] = card;
    else list.push(card);
    return;
  }
  let list = plan.cardsBySideModel[card.side].get(card.model);
  if (!list) {
    list = [];
    plan.cardsBySideModel[card.side].set(card.model, list);
  }
  const idx = list.findIndex(
    (existing) => (existing.operation ?? "*") === cardOp && existing.currency === card.currency,
  );
  if (idx >= 0) list[idx] = card;
  else list.push(card);
}

export async function evaluateCandidateCustomerMargin(
  db: SQL,
  input: {
    readonly candidateCard: RateCard;
    readonly modelPublicId: string;
    readonly effectiveFromIso: string;
    readonly preloadedPlan?: LoadedCompiledPricingPlan | undefined;
  },
): Promise<{ evaluation: MarginEvaluation; supplierUsdAtoms: bigint | null } | null> {
  const compiled =
    input.preloadedPlan ??
    (await loadCompiledPricingPlan(db, { ratedAtIso: input.effectiveFromIso }));
  const parsedRatedAtMs = Date.parse(input.effectiveFromIso);
  const ratedAtMs = Number.isFinite(parsedRatedAtMs) ? parsedRatedAtMs : Date.now();
  const testOp = inferProbeOperation(input.candidateCard);
  const sampleAttrs = input.candidateCard.matrix?.[0]?.match;

  const nativeSupplierCurrency = resolveNativeSupplierCurrency(
    compiled.pricingPlan,
    input.modelPublicId,
    testOp,
    undefined,
    ratedAtMs,
  );
  let supplierCompiled: CompiledSnapshot;
  try {
    const supplierSnap = resolvePricingSnapshot(compiled.pricingPlan, {
      side: "SUPPLIER",
      model: input.modelPublicId,
      operation: testOp,
      currency: nativeSupplierCurrency,
      rated_at: input.effectiveFromIso,
      ...(sampleAttrs ? { attrs: sampleAttrs } : {}),
    });
    supplierCompiled = compileSnapshot(supplierSnap);
  } catch (error) {
    if (error instanceof DomainError && error.code === "tariff_unavailable") return null;
    throw error;
  }

  let customerCompiled: CompiledSnapshot;
  try {
    const customerSnap = resolvePricingSnapshotForCard(compiled.pricingPlan, input.candidateCard, {
      side: "CUSTOMER",
      model: input.modelPublicId,
      operation: testOp,
      currency: input.candidateCard.currency,
      rated_at: input.effectiveFromIso,
      ...(sampleAttrs ? { attrs: sampleAttrs } : {}),
    });
    customerCompiled = compileSnapshot(customerSnap);
  } catch (error) {
    if (error instanceof DomainError && error.code === "tariff_unavailable") return null;
    throw error;
  }

  const { usages, inputCharacters } = buildMarginProbes(customerCompiled, supplierCompiled);
  const price = (card: CompiledSnapshot, usage: Usage) =>
    evaluateCompiledSnapshotInternal(card, normalizeUsageForSnapshot(card, usage), {
      inputCharacters,
      skipRequiredTokenCheck: true,
    }).total_atoms;

  const supplierCurrency = supplierCompiled.snapshot.currency;
  const customerCurrency = customerCompiled.snapshot.currency;
  const supplierToCustomerFx =
    supplierCurrency === customerCurrency
      ? null
      : (findActiveFx(compiled.pricingPlan, supplierCurrency, customerCurrency, ratedAtMs)?.raw
          .rate ?? null);

  const evaluation = usages
    .map((usage) =>
      evaluateMargin({
        customerCurrency,
        customerAtoms: price(customerCompiled, usage),
        supplierCurrency,
        supplierAtoms: price(supplierCompiled, usage),
        supplierToCustomerFx,
        decimalsMap: compiled.currencyDecimals,
        policy: { allow_negative_margin: false },
      }),
    )
    .reduce((least, current) =>
      (current.gross_margin_atoms ?? 0n) < (least.gross_margin_atoms ?? 0n) ? current : least,
    );
  const supplierUsdAtoms = computeSupplierUsdAtoms({
    plan: compiled.pricingPlan,
    supplierCurrency,
    supplierAtoms: evaluation.supplier_atoms,
    ratedAtMs,
    currencyDecimals: compiled.currencyDecimals,
  });
  return { evaluation, supplierUsdAtoms };
}
