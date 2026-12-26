import type { Usage } from "../../packages/ai/src/values/index.ts";
import {
  compileRatingPlan,
  compileSnapshot,
  evaluateCompiledSnapshotInternal,
  evaluateSnapshotAtoms,
  quoteCompiledSnapshotReservation,
  resolvePricingSnapshot,
  type RateCard,
} from "../../packages/kernel/src/index.ts";

type Snapshot = Parameters<typeof compileSnapshot>[0];

export function evaluateSnapshotBreakdown(
  snapshot: Snapshot,
  usage: Usage,
  options?: Parameters<typeof evaluateCompiledSnapshotInternal>[2],
) {
  return evaluateCompiledSnapshotInternal(compileSnapshot(snapshot), usage, {
    requireRatedDimensions: true,
    ...options,
    collectBreakdown: true,
  });
}

export function quoteSnapshotReservation(
  snapshot: Snapshot,
  measurement: Parameters<typeof quoteCompiledSnapshotReservation>[1],
  outputBound: Parameters<typeof quoteCompiledSnapshotReservation>[2],
) {
  return quoteCompiledSnapshotReservation(compileSnapshot(snapshot), measurement, outputBound);
}

export function flatCostAtoms(usage: Usage, pricing: Pick<RateCard, "currency" | "rates">): bigint {
  const card: RateCard = {
    id: "flat",
    side: "CUSTOMER",
    basis: "PROVIDER_USAGE",
    currency: pricing.currency,
    rates: pricing.rates,
    ceilings: {},
  };
  const snapshot = resolvePricingSnapshot(compileRatingPlan({ rateCards: [card] }), {
    side: "CUSTOMER",
    model: "model",
    operation: "chat",
    currency: pricing.currency,
    rated_at: "2026-06-15T12:00:00Z",
    attrs: {},
  });
  return evaluateSnapshotAtoms(snapshot, usage);
}
