import { expect, test } from "bun:test";
import {
  compileRatingPlan,
  evaluateSnapshotAtoms,
  resolvePricingSnapshot,
  validateRateCard,
  type RateCard,
} from "../index.ts";
import {
  evaluateSnapshotBreakdown,
  quoteSnapshotReservation,
  flatCostAtoms,
} from "../../../../tests/support/snapshot-pricing.ts";

function rate(atoms: number) {
  return { numerator: String(atoms), denominator: "1" };
}

const base: RateCard = {
  id: "base",
  side: "CUSTOMER",
  basis: "PROVIDER_USAGE",
  currency: "USD",
  rates: { input_tokens: rate(1), cache_write_tokens: rate(2), cache_write_12h_tokens: rate(5) },
  ceilings: { input_tokens: "10", cache_write_tokens: "10", cache_write_12h_tokens: "10" },
};

function resolve(card: RateCard, size?: string) {
  return resolvePricingSnapshot(compileRatingPlan({ rateCards: [card], requireCeilings: true }), {
    side: "CUSTOMER",
    model: "model",
    operation: card.operation === "images" ? "images" : "chat",
    currency: "USD",
    rated_at: "2026-06-15T12:00:00Z",
    attrs: size === undefined ? {} : { size },
  });
}

test("12h writes must replace the standard price only for their share of the total", () => {
  const usage = { input_tokens: "1", cache_write_tokens: "10", cache_write_12h_tokens: "3" };
  const standard = { currency: "USD", rates: { cache_write_tokens: rate(2) } };
  expect(flatCostAtoms(usage, standard)).toBe(20n);
  expect(flatCostAtoms(usage, base)).toBe(30n);
  expect(
    evaluateSnapshotAtoms(resolve(base), { input_tokens: "1", cache_write_tokens: "10" }),
  ).toBe(21n);
  expect(evaluateSnapshotAtoms(resolve(base), usage)).toBe(30n);
});

test("counting 12h writes twice or removing them before tier selection changes the context price", () => {
  const snapshot = resolve({
    ...base,
    cliff: {
      driver: ["input_tokens", "cache_write_tokens"],
      tiers: [
        { min_driver: "0", rates: {} },
        {
          min_driver: "11",
          rates: { cache_write_tokens: rate(4), cache_write_12h_tokens: rate(8) },
        },
      ],
    },
  });
  const writes = { cache_write_tokens: "4", cache_write_12h_tokens: "2" };
  expect(evaluateSnapshotBreakdown(snapshot, { ...writes, input_tokens: "6" })).toMatchObject({
    matched_cliff_tier_index: 0,
    total_atoms: 20n,
  });
  expect(evaluateSnapshotBreakdown(snapshot, { ...writes, input_tokens: "7" })).toMatchObject({
    matched_cliff_tier_index: 1,
    total_atoms: 31n,
  });
});

test.each([
  [2, 5],
  [5, 2],
])(
  "reservation with standard rate %i and 12h rate %i must cover the costliest partition",
  (short, long) => {
    const card = {
      ...base,
      basis: "PROVIDER_USAGE" as const,
      rates: { ...base.rates, cache_write_tokens: rate(short), cache_write_12h_tokens: rate(long) },
    };
    const snapshot = resolve(card);
    for (const [measurement, expected] of [
      [{ estimatedInputTokens: 4 }, "20"],
      [{}, "60"],
    ] as const) {
      expect(quoteSnapshotReservation(snapshot, measurement, 0).amount_atoms).toBe(expected);
    }
  },
);

test("an independent 12h price, a double-counted cliff or an oversized subset must be rejected", () => {
  expect(() => validateRateCard(base)).not.toThrow();
  expect(() => validateRateCard({ ...base, rates: { cache_write_12h_tokens: rate(5) } })).toThrow(
    /total cache write/,
  );
  expect(() =>
    validateRateCard({ ...base, ceilings: { ...base.ceilings, cache_write_12h_tokens: "11" } }),
  ).toThrow(/ceiling/);
  expect(() =>
    validateRateCard({
      ...base,
      cliff: {
        driver: ["cache_write_tokens", "cache_write_12h_tokens"],
        tiers: [{ min_driver: "0", rates: {} }],
      },
    }),
  ).toThrow(/total write/);
});

test.each([
  [undefined, 36n],
  ["auto", 36n],
  ["1024x1536", 36n],
  ["1537X1024", 60n],
  ["2k", 60n],
  ["3072x768", 60n],
  ["512x3073", 96n],
  ["4K", 96n],
] as const)(
  "two images of size %s must use the longest side for both reservation and settlement",
  (size, expected) => {
    const snapshot = resolve(
      {
        ...base,
        operation: "images",
        rates: { images: rate(18) },
        ceilings: { images: "5" },
        matrix: [
          { match: { image_size_tier: "2K" }, rates: { images: rate(30) } },
          { match: { image_size_tier: "4K" }, rates: { images: rate(48) } },
        ],
      },
      size,
    );
    expect(quoteSnapshotReservation(snapshot, { images: 2 }, 0).amount_atoms).toBe(
      String(expected),
    );
    expect(evaluateSnapshotAtoms(snapshot, { images: "2" })).toBe(expected);
  },
);

const inputOnly = { input_tokens: rate(10), output_tokens: rate(20) };
const mixedUsage = {
  input_tokens: "100",
  output_tokens: "1",
  cached_input_tokens: "30",
  cache_write_tokens: "7",
  cache_write_5m_tokens: "5",
  cache_write_1h_tokens: "2",
};

test.each([
  ["no cache price", {}, 1390n],
  ["a free cache read price", { cached_input_tokens: rate(0) }, 1090n],
  ["only a cache read price", { cached_input_tokens: rate(1) }, 1120n],
  ["only an aggregate write price", { cache_write_tokens: rate(12) }, 1404n],
  ["only a 5m write price", { cache_write_5m_tokens: rate(12) }, 1400n],
  ["only a 1h write price", { cache_write_1h_tokens: rate(20) }, 1410n],
  [
    "every cache price",
    {
      cached_input_tokens: rate(1),
      cache_write_5m_tokens: rate(12),
      cache_write_1h_tokens: rate(20),
    },
    1150n,
  ],
])("symptom: cache tokens were free on a card with %s", (_name, rates, atoms) => {
  const card = { ...base, rates: { ...inputOnly, ...rates } };
  const ceilings = Object.fromEntries(Object.keys(card.rates).map((dim) => [dim, "1000"]));
  expect(evaluateSnapshotAtoms(resolve({ ...card, ceilings }), mixedUsage)).toBe(atoms);
});

test("symptom: cache tokens without a price kept the short-context input price in the long tier", () => {
  const snapshot = resolve({
    ...base,
    rates: inputOnly,
    ceilings: { input_tokens: "1000", output_tokens: "1000", cached_input_tokens: "1000" },
    cliff: {
      driver: ["input_tokens", "cached_input_tokens"],
      tiers: [
        { min_driver: "0", rates: {} },
        { min_driver: "130", rates: { input_tokens: rate(15) } },
      ],
    },
  });
  const usage = { input_tokens: "100", output_tokens: "1" };
  expect(evaluateSnapshotAtoms(snapshot, { ...usage, cached_input_tokens: "29" })).toBe(1310n);
  expect(evaluateSnapshotAtoms(snapshot, { ...usage, cached_input_tokens: "30" })).toBe(1970n);
});

test("symptom: 12h cache writes were free when only the standard input price exists", () => {
  const snapshot = resolve({
    ...base,
    rates: inputOnly,
    ceilings: { input_tokens: "10", output_tokens: "10" },
  });
  const writes = { cache_write_tokens: "10", cache_write_12h_tokens: "3" };
  expect(
    evaluateSnapshotAtoms(snapshot, { input_tokens: "1", output_tokens: "0", ...writes }),
  ).toBe(110n);
});
