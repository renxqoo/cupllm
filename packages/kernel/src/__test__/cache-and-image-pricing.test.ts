import { expect, test } from "bun:test";
import {
  convertDisplayRatesToPriceVersionPayload,
  extractDisplayRatesFromPriceVersion,
  sumUsageTokenCounts,
  totalUsageTokens,
  compileRatingPlan,
  DEFAULT_CURRENCY_DECIMALS,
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

test("property: a 12h subset cannot promote the same writes to a higher cliff even without a 12h rate", () => {
  for (const priced of [false, true]) {
    const rates = priced ? base.rates : { input_tokens: rate(1), cache_write_tokens: rate(100) };
    const tiers = [
      { min_driver: "0", rates: {} },
      { min_driver: "5", rates: { cache_write_tokens: rate(1000) } },
    ];
    const card: RateCard = { ...base, rates, cliff: { driver: ["cache_write_tokens"], tiers } };
    const snapshot = resolve(card);
    for (const total of [4, 5, 6]) {
      const quote = quoteSnapshotReservation(snapshot, { estimatedInputTokens: total }, 0);
      for (let long = 0; long <= total; long++) {
        const actual = evaluateSnapshotBreakdown(snapshot, {
          input_tokens: "0",
          cache_write_tokens: String(total),
          cache_write_12h_tokens: String(long),
        });
        expect(actual.matched_cliff_tier_index).toBe(total < 5 ? 0 : 1);
        expect(actual.total_atoms).toBeLessThanOrEqual(BigInt(quote.amount_atoms));
      }
    }
    expect(() =>
      resolve({
        ...card,
        cliff: { driver: ["cache_write_tokens", "cache_write_12h_tokens"], tiers },
      }),
    ).toThrow(/total write/);
  }
});

test.each(["none", "5m", "any"] as const)(
  "property: %s cache scope excludes unreachable charges from linear, quantized and formula holds",
  (cacheWrites) => {
    const rates = {
      input_tokens: rate(1),
      cache_write_5m_tokens: rate(10),
      cache_write_1h_tokens: rate(100),
    };
    const ceilings = {
      input_tokens: "10",
      cache_write_5m_tokens: "10",
      cache_write_1h_tokens: "10",
    };
    const linear = { ...base, rates, ceilings };
    const formula: RateCard = {
      ...linear,
      rates: {},
      formula: {
        version: 1,
        mode: "expression",
        expr: "(input_tokens + 10 * cache_write_5m_tokens + 100 * cache_write_1h_tokens) / 1e9",
      },
    };
    for (const card of [
      linear,
      { ...linear, quantizers: { input_tokens: { step: "1" } } },
      formula,
    ]) {
      const snapshot = resolve(card);
      for (const estimatedInputTokens of [1, 5, 10]) {
        const quote = quoteSnapshotReservation(snapshot, { estimatedInputTokens, cacheWrites }, 0);
        const highest = cacheWrites === "none" ? 1 : cacheWrites === "5m" ? 10 : 100;
        expect(quote.amount_atoms).toBe(String(estimatedInputTokens * highest));
      }
    }
  },
);

test("property: unavailable cache writes cannot trigger a cliff or a ceiling hold", () => {
  for (const driver of ["cache_write_tokens", "cache_write_1h_tokens"] as const) {
    const card: RateCard = {
      ...base,
      rates: { input_tokens: rate(1), [driver]: rate(20) },
      ceilings: { input_tokens: "10", [driver]: "10" },
      cliff: {
        driver: [driver],
        tiers: [
          { min_driver: "0", rates: {} },
          { min_driver: "1", rates: { input_tokens: rate(100) } },
        ],
      },
    };
    for (const quantizers of [undefined, { input_tokens: { step: "2" } }]) {
      const snapshot = resolve(quantizers ? { ...card, quantizers } : card);
      for (const estimatedInputTokens of [undefined, 10]) {
        const quote = (cacheWrites: "none" | "any") =>
          quoteSnapshotReservation(snapshot, { estimatedInputTokens, cacheWrites }, 0);
        expect(BigInt(quote("any").amount_atoms)).toBeGreaterThanOrEqual(200n);
        expect(quote("none").amount_atoms).toBe("10");
      }
    }
  }
});

test.each([
  ["cache_write_5m_tokens", "cache_write_1h_tokens"],
  ["cache_write_1h_tokens", "cache_write_5m_tokens"],
] as const)("property: omitted free %s cannot exempt known unpriced %s", (free, ordinary) => {
  const snapshot = resolve({
    ...base,
    rates: { input_tokens: rate(10), [free]: rate(0) },
    ceilings: { input_tokens: "100", [free]: "100" },
  });
  for (const writes of [1, 7, 53]) {
    for (const extra of [{}, { [free]: "0" }, { cache_write_tokens: String(writes + 2) }]) {
      const usage = { input_tokens: "2", [ordinary]: String(writes), ...extra };
      const expected = BigInt((2 + writes) * 10);
      expect(evaluateSnapshotAtoms(snapshot, usage)).toBe(expected);
      expect(evaluateSnapshotBreakdown(snapshot, usage).total_atoms).toBe(expected);
    }
  }
});

test.each(["0", "0.125", "8"])(
  "property: a 12h price of %s survives a catalog round trip and bills only its subset",
  (long) => {
    const rates = { cache_write: "2", cache_write_12h: long };
    const card = convertDisplayRatesToPriceVersionPayload(rates, "USD");
    expect(card.rates.cache_write_tokens).toEqual(rate(2000));
    expect(card.rates.cache_write_12h_tokens).toEqual(rate(Number(long) * 1000));
    expect(extractDisplayRatesFromPriceVersion(card.rates, {}, "USD")).toEqual(rates);
  },
);

test.each([0n, 1n, 9007199254740993n])(
  "property: chart sums preserve 12h %s without counting it twice",
  (long) => {
    const row = {
      input_tokens: "1",
      output_tokens: "7",
      cached_input_tokens: "2",
      reasoning_tokens: "4",
      cache_write_tokens: String(3n + long),
      cache_write_12h_tokens: String(long),
    };
    const combined = sumUsageTokenCounts(row, row);
    expect(combined).toMatchObject({ cache_write_12h_tokens: String(2n * long) });
    expect(totalUsageTokens(combined)).toBe(26n + 2n * long);
  },
);

test("property: 12h evidence cannot erase a short-duration bill or change a total-based tier", () => {
  const snapshot = resolve({
    ...base,
    rates: {
      input_tokens: rate(3),
      output_tokens: rate(7),
      cache_write_5m_tokens: rate(4),
      cache_write_1h_tokens: rate(5),
    },
    ceilings: {
      input_tokens: "15",
      output_tokens: "3",
      cache_write_5m_tokens: "10",
      cache_write_1h_tokens: "10",
    },
    cliff: {
      driver: ["cache_write_tokens"],
      tiers: [
        { min_driver: "0", rates: {} },
        { min_driver: "8", rates: { input_tokens: rate(6) } },
      ],
    },
  });
  for (const writes of [7, 8, 9]) {
    for (let long = 0; long <= writes; long++) {
      const usage = {
        input_tokens: "2",
        output_tokens: "2",
        cache_write_tokens: String(writes),
        cache_write_12h_tokens: String(long),
      };
      const expected = BigInt(14 + (writes - long) * 4 + (2 + long) * (writes >= 8 ? 6 : 3));
      expect(evaluateSnapshotAtoms(snapshot, usage)).toBe(expected);
      expect(evaluateSnapshotBreakdown(snapshot, usage).total_atoms).toBe(expected);
    }
  }
});

test("a full 12h subset must not hide ambiguous media input from partitioned pricing", () => {
  const snapshot = resolve({
    ...base,
    media_pricing: "partitioned",
    rates: { input_tokens: rate(3), image_input_tokens: rate(7), cache_write_5m_tokens: rate(4) },
    ceilings: { input_tokens: "15", image_input_tokens: "3", cache_write_5m_tokens: "10" },
  });
  const input = { input_tokens: "5", image_input_tokens: "2" };
  expect(evaluateSnapshotAtoms(snapshot, input)).toBe(23n);
  for (const long of ["0", "1", "2"]) {
    expect(() =>
      evaluateSnapshotAtoms(snapshot, {
        ...input,
        cache_write_tokens: "2",
        cache_write_12h_tokens: long,
      }),
    ).toThrow(expect.objectContaining({ code: "invalid_upstream_usage" }));
  }
});

test("property: cost plus cannot lose supplier writes when either duration is implied by the total", () => {
  const plan = compileRatingPlan({
    rateCards: [
      {
        id: "base",
        side: "SUPPLIER",
        currency: "USD",
        model: "m",
        basis: "PROVIDER_USAGE",
        rates: {
          input_tokens: rate(2),
          cache_write_5m_tokens: rate(4),
          cache_write_1h_tokens: rate(7),
        },
        ceilings: { input_tokens: "20", cache_write_5m_tokens: "20", cache_write_1h_tokens: "20" },
      },
      {
        id: "plus",
        side: "CUSTOMER",
        currency: "USD",
        model: "m",
        basis: "PROVIDER_USAGE",
        rates: {},
        ceilings: { input_tokens: "20" },
        formula: { version: 1, mode: "cost_plus", expr: "supplier_cost * 1.20" },
      },
    ],
    currencyDecimals: DEFAULT_CURRENCY_DECIMALS,
  });
  const snapshot = resolvePricingSnapshot(plan, {
    side: "CUSTOMER",
    model: "m",
    operation: "chat",
    currency: "USD",
    rated_at: "2026-06-15T12:00:00Z",
  });
  for (let short = 0; short <= 10; short++) {
    const hourly = 10 - short;
    const expected = BigInt(Math.ceil(((10 + short * 4 + hourly * 7) * 6) / 5));
    for (const evidence of [
      { cache_write_5m_tokens: String(short), cache_write_1h_tokens: String(hourly) },
      { cache_write_5m_tokens: String(short) },
      { cache_write_1h_tokens: String(hourly) },
    ]) {
      expect(
        evaluateSnapshotAtoms(snapshot, {
          input_tokens: "5",
          cache_write_tokens: "10",
          ...evidence,
        }),
      ).toBe(expected);
    }
  }
});

test.each(["any", "5m"] as const)(
  "an unreachable short-write tier cannot inflate a %s ceiling hold",
  (cacheWrites) => {
    for (const cap of [1, 3, 9]) {
      const card = resolve({
        ...base,
        rates: { cache_write_tokens: rate(2), cache_write_12h_tokens: rate(3) },
        ceilings: { cache_write_tokens: "10", cache_write_12h_tokens: String(cap) },
        cliff: {
          driver: ["cache_write_5m_tokens"],
          tiers: [
            { min_driver: "0", rates: {} },
            { min_driver: "11", rates: { cache_write_tokens: rate(100) } },
          ],
        },
      });
      const quote = quoteSnapshotReservation(
        card,
        cacheWrites === "any" ? { estimatedInputTokens: 10, cacheWrites } : { cacheWrites },
        0,
      );
      expect(quote.amount_atoms).toBe(String(cacheWrites === "any" ? 20 + cap : 20));
    }
  },
);
