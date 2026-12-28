import type { Dimension, Operation } from "@gateway/ai/values";
import {
  GatewayError,
  type ModelPricingRates,
  type PriceVersionView,
  type PricingSpecContract,
} from "@gateway/contracts";
import {
  computePriceVersionDigest,
  fastUuidV7,
  loadCompiledPricingPlan,
  type CatalogItemKind,
  type LoadedCompiledPricingPlan,
} from "@gateway/db";
import {
  backfillCardCeilings,
  convertDisplayRatesToPriceVersionPayload,
  pricesServiceCall,
  validateRateCard,
  type CurrencyDecimalsMap,
  type FormulaSpec,
  type PricingSpec,
  type RateCard,
  type Rational,
} from "@gateway/kernel";
import type { SQL } from "bun";
import { DetailedGatewayError, parseJsonField, TS_ISO_FMT } from "../http.ts";
import { previewFormulaPricing } from "../pricing-formula-preview.ts";
import {
  evaluateCandidateCustomerMargin,
  overlayRateCardInCompiledPlan,
} from "../pricing-margin-probe.ts";
import {
  PRICE_VERSION_COLUMNS,
  resolvePriceVersionLifecycleStatuses,
  type RawPriceVersionDbRow,
  type RawPriceVersionRow,
} from "./pricing-lifecycle.ts";

export { PRICE_VERSION_COLUMNS, type RawPriceVersionDbRow, type RawPriceVersionRow };

export type ModelLockRow = {
  readonly id: string;
  readonly public_id: string;
  readonly context_window: number;
  readonly max_output_tokens: number;
  readonly kind: CatalogItemKind;
};

export type DisplayRateCardPublishSpec = {
  readonly model: ModelLockRow;
  readonly side: "SUPPLIER" | "CUSTOMER";
  readonly currency: string;
  readonly displayRates: ModelPricingRates;
  readonly checkNegativeMargin?: boolean | undefined;
};

export function mapPriceVersionRow(row: RawPriceVersionRow): PriceVersionView {
  return {
    id: row.id,
    model_id: row.model_id,
    operation: row.operation,
    side: row.side,
    currency: row.currency,
    basis: row.basis,
    rates: parseJsonField(row.rates, {}),
    ceilings: parseJsonField(row.ceilings, {}),
    pricing_spec: parseJsonField(row.pricing_spec, {}),
    version: row.version,
    effective_from: row.effective_from,
    effective_to: row.effective_to ?? null,
    cancelled_at: row.cancelled_at ?? null,
    lifecycle_status: row.lifecycle_status,
    is_dedicated: row.is_dedicated === true,
    source: row.source,
    source_digest: row.source_digest,
    created_at: row.created_at,
  };
}

export function buildKernelRateCard(input: {
  readonly id: string;
  readonly side: "CUSTOMER" | "SUPPLIER";
  readonly currency: string;
  readonly basis: "PROVIDER_USAGE" | "INPUT_CHARACTERS" | "REQUEST_COMPLETION";
  readonly modelPublicId: string;
  readonly operation: Operation | "*";
  readonly rates: Partial<Record<Dimension, Rational>>;
  readonly ceilings: Partial<Record<Dimension, string>>;
  readonly pricingSpec: PricingSpecContract | PricingSpec;
}): RateCard {
  const spec = input.pricingSpec;
  return {
    id: input.id,
    side: input.side,
    currency: input.currency,
    basis: input.basis,
    model: input.modelPublicId,
    operation: input.operation,
    rates: input.rates,
    ceilings: input.ceilings,
    ...(spec.media_pricing !== undefined ? { media_pricing: spec.media_pricing } : {}),
    ...(spec.quantizers !== undefined
      ? { quantizers: spec.quantizers as NonNullable<PricingSpec["quantizers"]> }
      : {}),
    ...(spec.cliff !== undefined ? { cliff: spec.cliff as NonNullable<PricingSpec["cliff"]> } : {}),
    ...(spec.progressive !== undefined ? { progressive: spec.progressive } : {}),
    ...(spec.matrix !== undefined
      ? { matrix: spec.matrix as NonNullable<PricingSpec["matrix"]> }
      : {}),
    ...(spec.reasoning_rate !== undefined ? { reasoning_rate: spec.reasoning_rate } : {}),
    ...(spec.min_charge_atoms !== undefined ? { min_charge_atoms: spec.min_charge_atoms } : {}),
    ...(spec.max_charge_atoms !== undefined ? { max_charge_atoms: spec.max_charge_atoms } : {}),
    ...(spec.formula !== undefined ? { formula: spec.formula as FormulaSpec } : {}),
  };
}

export function validateAndPrepareRateCard(input: {
  readonly id: string;
  readonly side: "CUSTOMER" | "SUPPLIER";
  readonly currency: string;
  readonly basis: "PROVIDER_USAGE" | "INPUT_CHARACTERS" | "REQUEST_COMPLETION";
  readonly modelRow: Pick<
    ModelLockRow,
    "public_id" | "context_window" | "max_output_tokens" | "kind"
  > | null;
  readonly operation: Operation | "*";
  readonly rates: Partial<Record<Dimension, Rational>>;
  readonly ceilings: Partial<Record<Dimension, string>>;
  readonly pricingSpec: PricingSpecContract | PricingSpec;
  readonly fallbackErrorMessage?: string | undefined;
}): RateCard {
  const rawCard = buildKernelRateCard({
    id: input.id,
    side: input.side,
    currency: input.currency,
    basis: input.basis,
    modelPublicId: input.modelRow?.public_id ?? "*",
    operation: input.operation,
    rates: input.rates,
    ceilings: input.ceilings,
    pricingSpec: input.pricingSpec,
  });
  const candidateCard = backfillCardCeilings(
    rawCard,
    input.modelRow
      ? {
          contextWindow: input.modelRow.context_window,
          maxOutputTokens: input.modelRow.max_output_tokens,
        }
      : undefined,
  );
  try {
    validateRateCard(candidateCard);
  } catch (error) {
    throw new GatewayError(
      400,
      "validation_error",
      error instanceof Error ? error.message : (input.fallbackErrorMessage ?? "Invalid rate card"),
    );
  }
  if (
    input.modelRow?.kind === "service" &&
    !pricesServiceCall(candidateCard, input.modelRow.public_id)
  )
    throw new GatewayError(
      422,
      "service_price_unsupported",
      "A service endpoint needs a requests rate or a formula",
    );
  return candidateCard;
}

export async function assertCurrenciesExistInTx(tx: SQL, codes: readonly string[]): Promise<void> {
  const uniqueCodes = [...new Set(codes)];
  if (uniqueCodes.length === 0) return;
  const rows = await tx<{ code: string }[]>`
    SELECT code
    FROM public.currencies
    WHERE code = ANY(${tx.array(uniqueCodes, "TEXT")})
  `;
  const existing = new Set(rows.map((row) => row.code));
  for (const code of uniqueCodes) {
    if (!existing.has(code)) {
      throw new GatewayError(404, "currency_not_found", `Currency not found: ${code}`);
    }
  }
}

export async function resolveEffectiveFromInTx(
  tx: SQL,
  requested?: string | undefined,
): Promise<string> {
  if (requested) return requested;
  const [clockRow] = await tx<{ now_iso: string }[]>`
    SELECT to_char(date_trunc('milliseconds', now()) AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS now_iso
  `;
  return clockRow?.now_iso ?? new Date().toISOString();
}

export async function allocateNextPriceVersionInTx(
  tx: SQL,
  input: {
    readonly modelId: string | null;
    readonly operation: string;
    readonly side: string;
    readonly currency: string;
    readonly modelAlreadyLocked?: boolean | undefined;
    readonly fallbackNextVersion?: number | undefined;
  },
): Promise<number> {
  if (!input.modelId) {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended('pv:' || ${input.operation} || ':' || ${input.side} || ':' || ${input.currency}, 0))`;
  } else if (!input.modelAlreadyLocked) {
    await tx`SELECT id FROM public.models WHERE id = ${input.modelId}::uuid FOR UPDATE`;
  }
  const [verRow] = input.modelId
    ? await tx<{ next_version: number }[]>`
        SELECT coalesce(max(version), 0) + 1 AS next_version
        FROM public.price_versions
        WHERE model_id = ${input.modelId}::uuid AND operation = ${input.operation}
          AND side = ${input.side} AND currency = ${input.currency}
      `
    : await tx<{ next_version: number }[]>`
        SELECT coalesce(max(version), 0) + 1 AS next_version
        FROM public.price_versions
        WHERE model_id IS NULL AND operation = ${input.operation}
          AND side = ${input.side} AND currency = ${input.currency}
      `;
  return verRow?.next_version ?? input.fallbackNextVersion ?? 1;
}

export async function insertPriceVersionInTx(
  tx: SQL,
  input: {
    readonly id: string;
    readonly modelId: string | null;
    readonly operation: Operation | "*";
    readonly side: "CUSTOMER" | "SUPPLIER";
    readonly currency: string;
    readonly basis: "PROVIDER_USAGE" | "INPUT_CHARACTERS" | "REQUEST_COMPLETION";
    readonly rates: Partial<Record<Dimension, Rational>>;
    readonly ceilings: Partial<Record<Dimension, string>>;
    readonly pricingSpec: PricingSpecContract | PricingSpec;
    readonly version: number;
    readonly effectiveFrom: string;
    readonly isDedicated: boolean;
    readonly source: "MANUAL" | "SYNC";
  },
): Promise<RawPriceVersionDbRow> {
  const digest = computePriceVersionDigest({
    modelId: input.modelId,
    operation: input.operation,
    side: input.side,
    currency: input.currency,
    basis: input.basis,
    rates: input.rates,
    ceilings: input.ceilings,
    pricingSpec: input.pricingSpec,
    version: input.version,
    effectiveFrom: input.effectiveFrom,
  });
  const [row] = await tx.unsafe<RawPriceVersionDbRow[]>(
    `INSERT INTO public.price_versions (
       id, model_id, operation, side, currency, basis,
       rates, ceilings, pricing_spec, version, effective_from, is_dedicated, source, source_digest
     )
     VALUES (
       $1::uuid, $2::uuid, $3, $4, $5, $6,
       $7::jsonb, $8::jsonb, $9::jsonb, $10, $11::timestamptz, $12, $13, $14
     )
     RETURNING ${PRICE_VERSION_COLUMNS}`,
    [
      input.id,
      input.modelId,
      input.operation,
      input.side,
      input.currency,
      input.basis,
      input.rates,
      input.ceilings,
      input.pricingSpec,
      input.version,
      input.effectiveFrom,
      input.isDedicated,
      input.source,
      digest,
    ],
  );
  return row!;
}

export async function assertCustomerMarginInTx(
  tx: SQL,
  input: {
    readonly candidateCard: RateCard;
    readonly modelPublicId: string;
    readonly effectiveFromIso: string;
    readonly allowNegativeMargin: boolean;
    readonly preloadedPlan?: LoadedCompiledPricingPlan | undefined;
  },
): Promise<void> {
  if (input.candidateCard.side !== "CUSTOMER" || input.allowNegativeMargin) return;
  const marginCheck = await evaluateCandidateCustomerMargin(tx, {
    candidateCard: input.candidateCard,
    modelPublicId: input.modelPublicId,
    effectiveFromIso: input.effectiveFromIso,
    preloadedPlan: input.preloadedPlan,
  });
  if (marginCheck?.evaluation.comparable && marginCheck.evaluation.is_negative_margin) {
    throw new DetailedGatewayError(
      422,
      "negative_margin_detected",
      "Customer rate card produces a negative gross margin against active supplier pricing; set allow_negative_margin: true to confirm",
      {
        customer_currency: marginCheck.evaluation.customer_currency,
        supplier_currency: marginCheck.evaluation.supplier_currency,
        customer_atoms: marginCheck.evaluation.customer_atoms.toString(),
        supplier_atoms: marginCheck.evaluation.supplier_atoms.toString(),
        normalized_supplier_atoms:
          marginCheck.evaluation.normalized_supplier_atoms?.toString() ?? null,
        supplier_usd_atoms:
          marginCheck.supplierUsdAtoms !== null ? marginCheck.supplierUsdAtoms.toString() : null,
        gross_margin_atoms: marginCheck.evaluation.gross_margin_atoms?.toString() ?? null,
        margin_bps: marginCheck.evaluation.margin_bps?.toString() ?? null,
        is_negative_margin: true,
      },
    );
  }
}

export async function assertFormulaGuardrailInTx(
  tx: SQL,
  input: {
    readonly modelId: string | null;
    readonly operation: Operation | "*";
    readonly side: "CUSTOMER" | "SUPPLIER";
    readonly currency: string;
    readonly pricingSpec: PricingSpecContract;
    readonly ceilings: Partial<Record<Dimension, string>>;
    readonly effectiveFrom: string;
  },
): Promise<void> {
  if (!input.pricingSpec.formula) return;
  const preview = await previewFormulaPricing(
    tx,
    {
      model_id: input.modelId,
      operation: input.operation,
      side: input.side,
      currency: input.currency,
      formula: input.pricingSpec.formula,
      ceilings: input.ceilings,
    },
    input.effectiveFrom,
  );
  if (!preview.valid) {
    throw new GatewayError(
      400,
      "validation_error",
      preview.errors.join("; ") || "Formula failed guardrail validation",
    );
  }
}

export async function publishDisplayRateCardsInTx(
  tx: SQL,
  input: {
    readonly cards: readonly DisplayRateCardPublishSpec[];
    readonly decimalsMap: CurrencyDecimalsMap;
    readonly effectiveFrom: string;
    readonly source: "MANUAL" | "SYNC";
    readonly allowNegativeMargin: boolean;
    readonly errorLabel: string;
    readonly fallbackErrorMessage?: string | undefined;
    readonly resolveLifecycle?: boolean | undefined;
  },
): Promise<PriceVersionView[]> {
  if (input.cards.length === 0) return [];

  type PreparedCard = {
    readonly id: string;
    readonly modelId: string;
    readonly side: "SUPPLIER" | "CUSTOMER";
    readonly currency: string;
    readonly rates: Partial<Record<Dimension, Rational>>;
    readonly ceilings: Partial<Record<Dimension, string>>;
    readonly pricingSpec: PricingSpec;
  };

  const prepared: PreparedCard[] = [];
  let preloadedPlan: LoadedCompiledPricingPlan | null = null;
  const pendingSupplierOverlays: RateCard[] = [];

  for (const card of input.cards) {
    const payload = convertDisplayRatesToPriceVersionPayload(
      card.displayRates,
      card.currency,
      input.decimalsMap,
    );
    if (
      Object.keys(payload.rates).length === 0 &&
      payload.pricingSpec.reasoning_rate === undefined
    ) {
      throw new GatewayError(
        400,
        "validation_error",
        `${input.errorLabel} ${card.side} ${card.currency} rate card for ${card.model.public_id} must specify at least one rate`,
      );
    }
    const id = fastUuidV7();
    const candidateCard = validateAndPrepareRateCard({
      id,
      side: card.side,
      currency: card.currency,
      basis: "PROVIDER_USAGE",
      modelRow: card.model,
      operation: "*",
      rates: payload.rates,
      ceilings: payload.ceilings,
      pricingSpec: payload.pricingSpec,
      fallbackErrorMessage: input.fallbackErrorMessage,
    });
    if (card.side === "SUPPLIER") {
      if (preloadedPlan) {
        overlayRateCardInCompiledPlan(preloadedPlan.pricingPlan, candidateCard);
      } else {
        pendingSupplierOverlays.push(candidateCard);
      }
    }
    if (
      card.checkNegativeMargin !== false &&
      card.side === "CUSTOMER" &&
      !input.allowNegativeMargin
    ) {
      if (!preloadedPlan) {
        preloadedPlan = await loadCompiledPricingPlan(tx, { ratedAtIso: input.effectiveFrom });
        for (const supCard of pendingSupplierOverlays) {
          overlayRateCardInCompiledPlan(preloadedPlan.pricingPlan, supCard);
        }
        pendingSupplierOverlays.length = 0;
      }
      await assertCustomerMarginInTx(tx, {
        candidateCard,
        modelPublicId: card.model.public_id,
        effectiveFromIso: input.effectiveFrom,
        allowNegativeMargin: input.allowNegativeMargin,
        preloadedPlan,
      });
    }
    prepared.push({
      id,
      modelId: card.model.id,
      side: card.side,
      currency: card.currency,
      rates: payload.rates,
      ceilings: payload.ceilings,
      pricingSpec: payload.pricingSpec,
    });
  }

  const uniqueModelIds = [...new Set(prepared.map((card) => card.modelId))].sort();
  await tx<{ id: string }[]>`
    SELECT id
    FROM public.models
    WHERE id = ANY(${tx.array(uniqueModelIds, "UUID")})
    ORDER BY id ASC
    FOR UPDATE
  `;
  const maxVersionRows = await tx<
    {
      model_id: string;
      operation: string;
      side: string;
      currency: string;
      max_version: number | string;
    }[]
  >`
    SELECT model_id, operation, side, currency, coalesce(max(version), 0)::int AS max_version
    FROM public.price_versions
    WHERE model_id = ANY(${tx.array(uniqueModelIds, "UUID")})
      AND operation = '*'
    GROUP BY model_id, operation, side, currency
  `;
  const versionCounter = new Map<string, number>();
  for (const row of maxVersionRows) {
    versionCounter.set(
      `${row.model_id}\0${row.operation}\0${row.side}\0${row.currency}`,
      Number(row.max_version) || 0,
    );
  }

  const ids: string[] = [];
  const modelIds: string[] = [];
  const sides: string[] = [];
  const currencies: string[] = [];
  const ratesJson: string[] = [];
  const ceilingsJson: string[] = [];
  const pricingSpecsJson: string[] = [];
  const versions: number[] = [];
  const digests: string[] = [];

  for (const card of prepared) {
    const scopeKey = `${card.modelId}\0*\0${card.side}\0${card.currency}`;
    const nextVersion = (versionCounter.get(scopeKey) ?? 0) + 1;
    versionCounter.set(scopeKey, nextVersion);
    const digest = computePriceVersionDigest({
      modelId: card.modelId,
      operation: "*",
      side: card.side,
      currency: card.currency,
      basis: "PROVIDER_USAGE",
      rates: card.rates,
      ceilings: card.ceilings,
      pricingSpec: card.pricingSpec,
      version: nextVersion,
      effectiveFrom: input.effectiveFrom,
    });
    ids.push(card.id);
    modelIds.push(card.modelId);
    sides.push(card.side);
    currencies.push(card.currency);
    ratesJson.push(JSON.stringify(card.rates));
    ceilingsJson.push(JSON.stringify(card.ceilings));
    pricingSpecsJson.push(JSON.stringify(card.pricingSpec));
    versions.push(nextVersion);
    digests.push(digest);
  }

  const insertedRows = await tx<RawPriceVersionDbRow[]>`
    INSERT INTO public.price_versions (
      id, model_id, operation, side, currency, basis,
      rates, ceilings, pricing_spec, version, effective_from, is_dedicated, source, source_digest
    )
    SELECT
      v.id,
      v.model_id,
      '*',
      v.side,
      v.currency,
      'PROVIDER_USAGE',
      v.rates::jsonb,
      v.ceilings::jsonb,
      v.pricing_spec::jsonb,
      v.version,
      ${input.effectiveFrom}::timestamptz,
      false,
      ${input.source},
      v.source_digest
    FROM UNNEST(
      ${tx.array(ids, "UUID")},
      ${tx.array(modelIds, "UUID")},
      ${tx.array(sides, "TEXT")},
      ${tx.array(currencies, "TEXT")},
      ${tx.array(ratesJson, "TEXT")},
      ${tx.array(ceilingsJson, "TEXT")},
      ${tx.array(pricingSpecsJson, "TEXT")},
      ${tx.array(versions, "INTEGER")},
      ${tx.array(digests, "TEXT")}
    ) AS v(id, model_id, side, currency, rates, ceilings, pricing_spec, version, source_digest)
    RETURNING
      id, model_id, operation, side, currency, basis, rates, ceilings, pricing_spec, version,
      to_char(effective_from AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS effective_from,
      to_char(effective_to AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS effective_to,
      to_char(cancelled_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS cancelled_at,
      is_dedicated, source, source_digest,
      to_char(created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at
  `;

  if (!input.resolveLifecycle) return [];

  const rowById = new Map(insertedRows.map((row) => [row.id, row]));
  const orderedRows: RawPriceVersionDbRow[] = [];
  for (const card of prepared) {
    const row = rowById.get(card.id);
    if (row) orderedRows.push(row);
  }
  const lifecycleById = await resolvePriceVersionLifecycleStatuses(tx, orderedRows);
  return orderedRows.map((row) =>
    mapPriceVersionRow({
      ...row,
      lifecycle_status: lifecycleById.get(row.id) ?? "ACTIVE",
    }),
  );
}
