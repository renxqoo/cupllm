import { DomainError } from "../errors.ts";
import { exceedsVisibleInputCeiling, type ReservationOutputBound } from "../reservation.ts";
import type { CompiledSnapshot } from "./compile-snapshot.ts";
import { tryQuoteFastLinearReservation } from "./fast-linear.ts";
import { quoteFormulaReservation } from "./reserve-formula.ts";
import { quoteStructuredReservation } from "./reserve-structured.ts";
import { reservableInputDimensions } from "./text-dimensions.ts";
import type { SnapshotReservationMeasurement, SnapshotReservationQuote } from "./types.ts";

export { reservableInputDimensions };

export function quoteCompiledSnapshotReservation(
  compiled: CompiledSnapshot,
  measurement: SnapshotReservationMeasurement,
  outputBound: ReservationOutputBound,
): SnapshotReservationQuote {
  const { card, snapshot } = compiled;
  if (outputBound !== "ceiling" && (!Number.isSafeInteger(outputBound) || outputBound < 0)) {
    throw new DomainError("billing_ceiling", "outputBound must be a nonnegative safe integer");
  }
  if (
    measurement.images !== undefined &&
    (!Number.isSafeInteger(measurement.images) || measurement.images < 1)
  ) {
    throw new DomainError("billing_ceiling", "images must be a positive safe integer");
  }
  const { candidates = 1 } = measurement;
  if (
    !Number.isSafeInteger(candidates) ||
    candidates < 1 ||
    (outputBound !== "ceiling" && !Number.isSafeInteger(outputBound * candidates))
  ) {
    throw new DomainError("billing_ceiling", "candidates must be a positive safe integer");
  }
  if (
    snapshot.basis === "PROVIDER_USAGE" &&
    (card.formula !== null ||
      card.activeDimensions.includes("input_tokens") ||
      (card.cliff?.driver.includes("input_tokens") ?? false)) &&
    exceedsVisibleInputCeiling(card.raw.ceilings.input_tokens, measurement.visibleInputTokens)
  ) {
    throw new DomainError(
      "input_reservation_ceiling",
      "Visible input estimate exceeds the configured input token ceiling",
    );
  }
  if (
    snapshot.basis === "PROVIDER_USAGE" &&
    outputBound !== "ceiling" &&
    (card.formula !== null ||
      card.activeDimensions.includes("output_tokens") ||
      (card.cliff?.driver.includes("output_tokens") ?? false)) &&
    card.raw.ceilings.output_tokens !== undefined &&
    BigInt(outputBound) > BigInt(card.raw.ceilings.output_tokens)
  ) {
    throw new DomainError("billing_ceiling", "Output bound exceeds reservation ceiling");
  }
  if (card.formula !== null) {
    return quoteFormulaReservation(
      compiled,
      measurement,
      outputBound,
      quoteCompiledSnapshotReservation,
    );
  }
  const fast = tryQuoteFastLinearReservation(compiled, measurement, outputBound);
  if (fast !== null) return fast;
  return quoteStructuredReservation(compiled, measurement, outputBound);
}
