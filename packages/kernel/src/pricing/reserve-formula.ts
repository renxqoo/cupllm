import { DomainError } from "../errors.ts";
import type { ReservationOutputBound } from "../reservation.ts";
import type { CompiledSnapshot } from "./compile-snapshot.ts";
import { scaleAtomsToMajorRational, scaleMajorRationalToAtoms } from "./formula-eval.ts";
import { evaluateFormulaReservationMajor } from "./formula-interval.ts";
import { ceilRational, compareRational, multiplyRational, ZERO_RATIONAL } from "./rational.ts";
import type { SnapshotReservationMeasurement, SnapshotReservationQuote } from "./types.ts";

export function quoteFormulaReservation(
  compiled: CompiledSnapshot,
  measurement: SnapshotReservationMeasurement,
  outputBound: ReservationOutputBound,
  quoteBaseline: (
    baseline: CompiledSnapshot,
    baselineMeasurement: SnapshotReservationMeasurement,
    bound: ReservationOutputBound,
  ) => SnapshotReservationQuote,
): SnapshotReservationQuote {
  const { card, snapshot } = compiled;
  const formula = card.formula!;
  let supplierReserveMajor = undefined;
  if (formula.usesSupplierCost) {
    if (!compiled.baselineSupplier) {
      throw new DomainError(
        "tariff_unavailable",
        "Baseline supplier pricing snapshot is required for supplier_cost reservation",
      );
    }
    const supQuote = quoteBaseline(
      compiled.baselineSupplier,
      { ...measurement, customMetrics: measurement.baselineCustomMetrics },
      outputBound,
    );
    supplierReserveMajor = scaleAtomsToMajorRational(
      { numerator: BigInt(supQuote.amount_atoms), denominator: 1n },
      snapshot.base_currency,
      compiled.baseCurrencyDecimals,
    );
  }
  const context = {
    ceilings: card.raw.ceilings,
    measurement,
    outputBound,
    runtimeContext: snapshot.formula_context,
    supplierReserveMajor,
  };
  const reserveMajor = evaluateFormulaReservationMajor({ ...context, formula });
  const automatic = formula.reserveExpr
    ? evaluateFormulaReservationMajor({ ...context, formula: { ...formula, reserveExpr: null } })
    : reserveMajor;
  const upper = compareRational(automatic, reserveMajor) > 0 ? automatic : reserveMajor;
  const clampedMajor = upper.numerator < 0n ? ZERO_RATIONAL : upper;
  const totalBaseAtoms = scaleMajorRationalToAtoms(
    clampedMajor,
    snapshot.base_currency,
    compiled.baseCurrencyDecimals,
  );
  const finalRational = multiplyRational(totalBaseAtoms, compiled.combinedMultiplier);
  let totalAtoms = ceilRational(finalRational);
  if (compiled.effectiveMinChargeAtoms !== null && totalAtoms < compiled.effectiveMinChargeAtoms) {
    totalAtoms = compiled.effectiveMinChargeAtoms;
  }
  if (compiled.effectiveMaxChargeAtoms !== null && totalAtoms > compiled.effectiveMaxChargeAtoms) {
    totalAtoms = compiled.effectiveMaxChargeAtoms;
  }
  return {
    currency: snapshot.currency,
    rate_card_id: snapshot.rate_card_id,
    amount_atoms: totalAtoms.toString(),
    matched_cliff_tier_index: null,
    worst_case_usage: {},
  };
}
