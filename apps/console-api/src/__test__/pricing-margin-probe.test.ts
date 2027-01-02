import { expect, test } from "bun:test";
import { loadCompiledPricingPlan } from "@gateway/db";
import type { RateCard } from "@gateway/kernel";
import {
  evaluateCandidateCustomerMargin,
  overlayRateCardInCompiledPlan,
} from "../pricing-margin-probe.ts";
import { createMockSql } from "./mock-sql.ts";

const rate = (numerator: number) => ({ numerator: String(numerator), denominator: "1" });

async function probe(
  supplier: RateCard["rates"],
  customer: RateCard["rates"],
  cliff?: RateCard["cliff"],
) {
  const db = createMockSql(() => []);
  const preloadedPlan = await loadCompiledPricingPlan(db);
  const card: RateCard = {
    id: "s",
    model: "m",
    side: "SUPPLIER",
    operation: "chat",
    basis: "PROVIDER_USAGE",
    currency: "USD",
    rates: supplier,
    ceilings: {},
  };
  overlayRateCardInCompiledPlan(preloadedPlan.pricingPlan, card);
  const result = await evaluateCandidateCustomerMargin(db, {
    preloadedPlan,
    modelPublicId: "m",
    effectiveFromIso: "2026-06-15T12:00:00Z",
    candidateCard: {
      ...card,
      id: "c",
      side: "CUSTOMER",
      rates: customer,
      ...(cliff && { cliff }),
    },
  });
  return result?.evaluation;
}

test.each([
  ["5m", 9, 3, 4, 7, -5000n],
  ["1h", 2, 9, 4, 7, -5000n],
  ["12h", 2, 3, 4, 0, -1000n],
  ["profitable", 2, 3, 4, 7, 1000n],
] as const)(
  "property: mixed cache rate cards expose the smallest valid probe margin (%s)",
  async (_, short, hour, ordinary, long, margin) => {
    const evaluation = await probe(
      {
        input_tokens: rate(1),
        cache_write_5m_tokens: rate(short),
        cache_write_1h_tokens: rate(hour),
      },
      {
        input_tokens: rate(1),
        cache_write_tokens: rate(ordinary),
        cache_write_12h_tokens: rate(long),
      },
    );
    expect(evaluation).toMatchObject({
      gross_margin_atoms: margin,
      allowed: margin >= 0n,
      reason: margin < 0n ? "negative_margin_blocked" : null,
    });
  },
);

test.each([1, 2, 3])(
  "a split price falling back to input on 12h cannot hide losses at aggregate supplier rate %s",
  async (supplierRate) => {
    const evaluation = await probe(
      { input_tokens: rate(1), cache_write_tokens: rate(supplierRate) },
      { input_tokens: rate(1), cache_write_5m_tokens: rate(3), cache_write_1h_tokens: rate(3) },
    );
    expect(evaluation).toMatchObject({
      gross_margin_atoms: BigInt(1 - supplierRate) * 1000n,
      allowed: supplierRate === 1,
    });
  },
);

test.each(["cache_write_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens"] as const)(
  "a tier driven by unpriced %s must be sampled before publication",
  async (driver) => {
    const evaluation = await probe(
      { input_tokens: rate(2) },
      { input_tokens: rate(3) },
      {
        driver: [driver],
        tiers: [
          { min_driver: "0", rates: {} },
          { min_driver: "1", rates: { input_tokens: rate(1) } },
        ],
      },
    );
    expect(evaluation).toMatchObject({
      gross_margin_atoms: -101000n,
      allowed: false,
      reason: "negative_margin_blocked",
    });
  },
);
