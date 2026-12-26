import { expect, test } from "bun:test";
import {
  MAX_LUA_SAFE_ATOMS,
  compileRatingPlan,
  currencyDecimals,
  evaluateMargin,
  evaluateSnapshotAtoms,
  formatAtomsToDecimal,
  isLuaSafeAtoms,
  isSettlementCurrency,
  parseDecimalToAtoms,
  perMillionRateToAtomRational,
  perUnitRateToAtomRational,
  resolvePricingSnapshot,
  type RateCard,
  type SettlementCurrency,
} from "../index.ts";
import { flatCostAtoms } from "../../../../tests/support/snapshot-pricing.ts";
import type { Usage } from "@gateway/ai/values";

function cost(usage: Usage, pricing: Parameters<typeof flatCostAtoms>[1]): string {
  return flatCostAtoms(usage, pricing).toString();
}

test("property: fractional dimensions share a single atom ceiling across exact denominators and quantities", () => {
  const divisors = [3n, 4n, 5n, 12n];
  const quantities = [0n, 1n, 2n, 3n, 4n, 5n, 9n, 9007199254740993n];
  for (const inputDivisor of divisors) {
    for (const outputDivisor of divisors) {
      for (const input of quantities) {
        for (const output of quantities) {
          const capacity = input * (60n / inputDivisor) + output * (60n / outputDivisor);
          const charge = cost(
            { input_tokens: String(input), output_tokens: String(output) },
            {
              currency: "USD",
              rates: {
                input_tokens: { numerator: "1", denominator: String(inputDivisor) },
                output_tokens: { numerator: "1", denominator: String(outputDivisor) },
              },
            },
          );
          const atoms = BigInt(charge);
          const scenario = `input=${input}/${inputDivisor}, output=${output}/${outputDivisor}`;
          expect(atoms * 60n >= capacity && (atoms - 1n) * 60n < capacity, scenario).toBe(true);
        }
      }
    }
  }
});
test("125 music milliseconds at eight atoms per second cost exactly one atom", () => {
  expect(
    cost(
      { music_ms: "125" },
      { currency: "USD", rates: { music_ms: { numerator: "8", denominator: "1000" } } },
    ),
  ).toBe("1");
});
test("large quantities stay exact and fractional music milliseconds are rejected", () => {
  expect(
    cost(
      { music_ms: "9007199254740993" },
      { currency: "USD", rates: { music_ms: { numerator: "1", denominator: "1" } } },
    ),
  ).toBe("9007199254740993");
  expect(() => cost({ music_ms: "0.125" }, { currency: "USD", rates: {} })).toThrow();
});

test("integral tariff terms and fractional duration share one final rounding", () => {
  expect(
    cost(
      { input_tokens: "1", output_tokens: "2", audio_seconds: "0.125" },
      {
        currency: "USD",
        rates: {
          input_tokens: { numerator: "1", denominator: "3" },
          output_tokens: { numerator: "1", denominator: "1" },
          audio_seconds: { numerator: "1", denominator: "2" },
        },
      },
    ),
  ).toBe("3");
});

test("explicit USD (9), CNY (9), POINTS (6), and custom currency fixed-point parsing and formatting preserve exact precision without implicit defaults", () => {
  expect(currencyDecimals("USD")).toBe(9);
  expect(currencyDecimals("CNY")).toBe(9);
  expect(currencyDecimals("POINTS")).toBe(6);
  expect(currencyDecimals("EUR", { EUR: 9 })).toBe(9);
  expect(isSettlementCurrency("USD")).toBe(true);
  expect(isSettlementCurrency("CNY")).toBe(true);
  expect(isSettlementCurrency("POINTS")).toBe(true);
  expect(isSettlementCurrency("EUR")).toBe(true);
  expect(isSettlementCurrency("usd")).toBe(false);
  expect(isSettlementCurrency("US")).toBe(false);
  expect(isSettlementCurrency("TOOLONGCCY")).toBe(false);
  expect(() => currencyDecimals("EUR" as SettlementCurrency)).toThrow(TypeError);

  expect(parseDecimalToAtoms("1", { currency: "USD" })).toBe("1000000000");
  expect(parseDecimalToAtoms("12.345", { currency: "USD" })).toBe("12345000000");
  expect(parseDecimalToAtoms("0.000000001", { currency: "USD" })).toBe("1");
  expect(parseDecimalToAtoms("-0.000000001", { currency: "USD", allowNegative: true })).toBe("-1");
  expect(parseDecimalToAtoms("0", { currency: "USD", allowZero: true })).toBe("0");
  expect(() => parseDecimalToAtoms("0.0000000001", { currency: "USD" })).toThrow(RangeError);

  expect(parseDecimalToAtoms("1", { currency: "POINTS" })).toBe("1000000");
  expect(parseDecimalToAtoms("12.345", { currency: "POINTS" })).toBe("12345000");
  expect(parseDecimalToAtoms("0.000001", { currency: "POINTS" })).toBe("1");
  expect(parseDecimalToAtoms("-0.000001", { currency: "POINTS", allowNegative: true })).toBe("-1");
  expect(parseDecimalToAtoms("0", { currency: "POINTS", allowZero: true })).toBe("0");
  expect(() => parseDecimalToAtoms("0.0000001", { currency: "POINTS" })).toThrow(RangeError);

  expect(parseDecimalToAtoms("99999999999999999999.999999999999999999", { decimals: 18 })).toBe(
    "9".repeat(38),
  );
  expect(() => parseDecimalToAtoms("0", { currency: "USD" })).toThrow(RangeError);
  expect(() => parseDecimalToAtoms("-1", { currency: "USD" })).toThrow(RangeError);
  expect(() =>
    parseDecimalToAtoms("-0", { currency: "USD", allowNegative: true, allowZero: true }),
  ).toThrow(TypeError);
  expect(() => parseDecimalToAtoms("1e5", { currency: "USD" })).toThrow(TypeError);
  expect(() => parseDecimalToAtoms(" 1.0", { currency: "USD" })).toThrow(TypeError);
  expect(() => parseDecimalToAtoms("100000000000000000000", { decimals: 18 })).toThrow(RangeError);
  expect(() => parseDecimalToAtoms("1", {} as unknown as { currency: SettlementCurrency })).toThrow(
    TypeError,
  );
  expect(() =>
    parseDecimalToAtoms("1", {
      currency: "USD",
      decimals: 9,
    } as unknown as { currency: SettlementCurrency }),
  ).toThrow(TypeError);

  expect(formatAtomsToDecimal("12345000000", { currency: "USD" })).toBe("12.345000000");
  expect(formatAtomsToDecimal("1", { currency: "USD" })).toBe("0.000000001");
  expect(formatAtomsToDecimal("-1", { currency: "USD" })).toBe("-0.000000001");
  expect(formatAtomsToDecimal("0", { currency: "USD" })).toBe("0.000000000");
  expect(
    formatAtomsToDecimal("12345000000", {
      currency: "USD",
      trimTrailingZeros: true,
      minDecimals: 2,
    }),
  ).toBe("12.345");
  expect(
    formatAtomsToDecimal("12000000000", {
      currency: "USD",
      trimTrailingZeros: true,
      minDecimals: 2,
    }),
  ).toBe("12.00");
  expect(formatAtomsToDecimal("12345678900", { currency: "USD", fixedDecimals: 4 })).toBe(
    "12.3456",
  );

  expect(formatAtomsToDecimal(12_345_000n, { currency: "POINTS" })).toBe("12.345000");
  expect(formatAtomsToDecimal(1n, { currency: "POINTS" })).toBe("0.000001");
  expect(formatAtomsToDecimal(12_345_000n, { currency: "POINTS", trimTrailingZeros: true })).toBe(
    "12.345",
  );
  expect(formatAtomsToDecimal("9".repeat(38), { decimals: 18 })).toBe(
    "99999999999999999999.999999999999999999",
  );
});

test("MAX_LUA_SAFE_ATOMS defines the exact 52-bit IEEE-754 safe integer bound for Redis Lua", () => {
  expect(MAX_LUA_SAFE_ATOMS).toBe(4_503_599_627_370_495n);
  expect(MAX_LUA_SAFE_ATOMS).toBe((1n << 52n) - 1n);
  expect(BigInt(Number(MAX_LUA_SAFE_ATOMS))).toBe(MAX_LUA_SAFE_ATOMS);
  expect(Number.isSafeInteger(Number(MAX_LUA_SAFE_ATOMS))).toBe(true);
  expect(isLuaSafeAtoms(0n)).toBe(true);
  expect(isLuaSafeAtoms(MAX_LUA_SAFE_ATOMS)).toBe(true);
  expect(isLuaSafeAtoms(-MAX_LUA_SAFE_ATOMS)).toBe(true);
  expect(isLuaSafeAtoms(MAX_LUA_SAFE_ATOMS + 1n)).toBe(false);
  expect(isLuaSafeAtoms(-MAX_LUA_SAFE_ATOMS - 1n)).toBe(false);
});

test("sub-nanodollar per-1M-token rational pricing stays exact in USD (9) and POINTS (6) with single settlement ceil", () => {
  expect(perMillionRateToAtomRational("3", "USD")).toEqual({ numerator: "3000", denominator: "1" });
  expect(perMillionRateToAtomRational("0.001", "USD")).toEqual({
    numerator: "1",
    denominator: "1",
  });
  expect(perMillionRateToAtomRational("0.0005", "USD")).toEqual({
    numerator: "1",
    denominator: "2",
  });
  expect(perMillionRateToAtomRational("0.0001", "USD")).toEqual({
    numerator: "1",
    denominator: "10",
  });
  expect(perMillionRateToAtomRational("0.000001", "USD")).toEqual({
    numerator: "1",
    denominator: "1000",
  });
  expect(perMillionRateToAtomRational("1/3000", "USD")).toEqual({
    numerator: "1",
    denominator: "3",
  });
  expect(perMillionRateToAtomRational("0.5", "POINTS")).toEqual({
    numerator: "1",
    denominator: "2",
  });
  expect(perMillionRateToAtomRational("0.0005", "POINTS")).toEqual({
    numerator: "1",
    denominator: "2000",
  });
  expect(perUnitRateToAtomRational("0.04", "USD")).toEqual({
    numerator: "40000000",
    denominator: "1",
  });
  expect(perUnitRateToAtomRational("40", "POINTS")).toEqual({
    numerator: "40000000",
    denominator: "1",
  });

  const subNanoUsdPricing = {
    currency: "USD",
    rates: {
      input_tokens: perMillionRateToAtomRational("0.0005", "USD"),
      output_tokens: perMillionRateToAtomRational("0.0008", "USD"),
      cached_input_tokens: perMillionRateToAtomRational("0.00005", "USD"),
    },
  };
  expect(
    flatCostAtoms(
      { input_tokens: "1000000", output_tokens: "0", cached_input_tokens: "0" },
      subNanoUsdPricing,
    ),
  ).toBe(500_000n);
  expect(formatAtomsToDecimal(500_000n, { currency: "USD" })).toBe("0.000500000");
  expect(
    flatCostAtoms(
      { input_tokens: "1", output_tokens: "0", cached_input_tokens: "1" },
      subNanoUsdPricing,
    ),
  ).toBe(1n);
  expect(flatCostAtoms({ input_tokens: "1", output_tokens: "1" }, subNanoUsdPricing)).toBe(2n);
  expect(
    flatCostAtoms(
      { input_tokens: "1000", output_tokens: "500", cached_input_tokens: "2000" },
      subNanoUsdPricing,
    ),
  ).toBe(1000n);

  const fx = { numerator: "1", denominator: "2" };
  const nominalFx = { numerator: "500", denominator: "1" };
  const usdCard: RateCard = {
    id: "ultra-cheap-usd",
    side: "CUSTOMER",
    currency: "USD",
    basis: "PROVIDER_USAGE",
    model: "nano",
    operation: "chat",
    rates: subNanoUsdPricing.rates,
    ceilings: { input_tokens: "1000000", output_tokens: "1000000", cached_input_tokens: "1000000" },
  };
  const plan = compileRatingPlan({
    rateCards: [usdCard],
    fxRates: [
      {
        id: "fx-usd-points-500",
        base_currency: "USD",
        quote_currency: "POINTS",
        rate: nominalFx,
        effective_from: "2026-01-01T00:00:00Z",
      },
    ],
  });
  const snapshot = resolvePricingSnapshot(plan, {
    side: "CUSTOMER",
    model: "nano",
    operation: "chat",
    currency: "POINTS",
    rated_at: "2026-12-08T00:00:00Z",
  });
  expect(snapshot.fx_rate).toEqual(nominalFx);
  expect(snapshot.atom_fx_rate).toEqual(fx);
  expect(
    evaluateSnapshotAtoms(snapshot, {
      input_tokens: "1000000",
      output_tokens: "0",
      cached_input_tokens: "0",
    }),
  ).toBe(250_000n);

  const margin = evaluateMargin({
    customerCurrency: "POINTS",
    customerAtoms: 600_000_000n,
    supplierCurrency: "USD",
    supplierAtoms: 1_000_000_000n,
    supplierToCustomerFx: nominalFx,
  });
  expect(margin.comparable).toBe(true);
  expect(margin.normalized_supplier_atoms).toBe(500_000_000n);
  expect(margin.gross_margin_atoms).toBe(100_000_000n);
});

test("flat pricing stays exact across fast-path, BigInt, multi-dimension, zero-rate, and NUMERIC(38,0) boundaries", () => {
  const fastPricing = {
    currency: "USD",
    rates: {
      input_tokens: { numerator: "500000000", denominator: "1" },
      output_tokens: { numerator: "500000000", denominator: "1" },
    },
  } as const;

  const fastEdgeUsage = { input_tokens: "999999", output_tokens: "999999" };
  expect(flatCostAtoms(fastEdgeUsage, fastPricing)).toBe(999999000000000n);

  const overflowFastLenUsage = { input_tokens: "1000000", output_tokens: "1" };
  expect(flatCostAtoms(overflowFastLenUsage, fastPricing)).toBe(500000500000000n);

  const slowRatePricing = {
    currency: "USD",
    rates: {
      input_tokens: { numerator: "500000001", denominator: "1" },
      cached_input_tokens: { numerator: "1", denominator: "3" },
      cache_write_5m_tokens: { numerator: "5", denominator: "4" },
      cache_write_1h_tokens: { numerator: "7", denominator: "4" },
      output_tokens: { numerator: "11", denominator: "6" },
      characters: { numerator: "2", denominator: "5" },
      images: { numerator: "100", denominator: "1" },
      audio_seconds: { numerator: "3", denominator: "8" },
      video_seconds: { numerator: "7", denominator: "2" },
      music_ms: { numerator: "1", denominator: "125" },
      requests: { numerator: "1", denominator: "7" },
    },
  } as const;
  const multiDimUsage = {
    input_tokens: "100",
    cached_input_tokens: "7",
    cache_write_5m_tokens: "9",
    cache_write_1h_tokens: "11",
    output_tokens: "13",
    characters: "17",
    images: "2",
    audio_seconds: "1.25",
    video_seconds: "0.5",
    music_ms: "375",
    requests: "1",
  };
  expect(flatCostAtoms(multiDimUsage, slowRatePricing)).toBe(50000000369n);

  const zeroPricing = {
    currency: "USD",
    rates: {
      input_tokens: { numerator: "0", denominator: "1" },
      output_tokens: { numerator: "0", denominator: "1" },
    },
  } as const;
  const hugeUsage = {
    input_tokens: "1000000000000000000000000000000",
    output_tokens: "1000000000000000000000000000000",
  };
  expect(flatCostAtoms(hugeUsage, zeroPricing)).toBe(0n);

  const maxPricing = {
    currency: "USD",
    rates: { input_tokens: { numerator: "1", denominator: "1" } },
  } as const;
  const maxAtomsStr = "9".repeat(38);
  expect(flatCostAtoms({ input_tokens: maxAtomsStr }, maxPricing).toString()).toBe(maxAtomsStr);

  const overflowPricing = {
    currency: "USD",
    rates: { input_tokens: { numerator: "10", denominator: "1" } },
  } as const;
  const justOverUsage = { input_tokens: `1${"0".repeat(37)}` };
  expect(() => flatCostAtoms(justOverUsage, overflowPricing)).toThrow(RangeError);
});

test("symptom: flat pricing accepts mismatched partial cache write partitions and reasoning_tokens above output_tokens", () => {
  const pricing = {
    currency: "USD",
    rates: {
      input_tokens: { numerator: "1", denominator: "1" },
      output_tokens: { numerator: "1", denominator: "1" },
      cache_write_5m_tokens: { numerator: "2", denominator: "1" },
      cache_write_1h_tokens: { numerator: "3", denominator: "1" },
    },
  } as const;

  const charge = (usage: Usage) =>
    flatCostAtoms({ input_tokens: "0", output_tokens: "0", ...usage }, pricing);

  for (const invalidCacheUsage of [
    { cache_write_tokens: "10", cache_write_5m_tokens: "11" },
    { cache_write_tokens: "10", cache_write_1h_tokens: "11" },
    { cache_write_tokens: "9007199254740992", cache_write_1h_tokens: "9007199254740993" },
  ]) {
    expect(() => charge(invalidCacheUsage)).toThrow("Provider cache write partitions disagree");
  }

  expect(() => charge({ cache_write_tokens: "10", cache_write_1h_tokens: "4" })).toThrow(
    "omitted cache write usage",
  );

  for (const aggregate of [0n, 1n, 10n, 9007199254740992n]) {
    for (const detail of [0n, aggregate, aggregate + 1n]) {
      for (const dimension of ["cache_write_5m_tokens", "cache_write_1h_tokens"] as const) {
        const received = { cache_write_tokens: String(aggregate), [dimension]: String(detail) };
        const other =
          dimension === "cache_write_5m_tokens" ? "cache_write_1h_tokens" : "cache_write_5m_tokens";
        const price = () => charge(received);
        if (detail > aggregate) expect(price).toThrow("Provider cache write partitions disagree");
        else if (aggregate > 0n) {
          expect(price).toThrow("omitted cache write usage");
          const rest = aggregate - detail;
          const [own, remaining] = dimension === "cache_write_5m_tokens" ? [2n, 3n] : [3n, 2n];
          expect(charge({ ...received, [other]: String(rest) })).toBe(
            detail * own + rest * remaining,
          );
        } else expect(price()).toBe(0n);
      }
      const price = () =>
        charge({ output_tokens: String(aggregate), reasoning_tokens: String(detail) });
      if (detail > aggregate) expect(price).toThrow("Reasoning usage exceeds total output");
      else expect(price()).toBe(aggregate);
    }
  }

  const badReasoning = { output_tokens: "5", reasoning_tokens: "6" };
  expect(() => charge(badReasoning)).toThrow("Reasoning usage exceeds total output");
  expect(charge({ output_tokens: "5", reasoning_tokens: "5" })).toBe(5n);
});

test("symptom: flat pricing loses float64 precision across 21 unit-safe dimensions", () => {
  const unitDims = [
    "input_tokens",
    "output_tokens",
    "cached_input_tokens",
    "cache_write_5m_tokens",
    "cache_write_1h_tokens",
    "image_input_tokens",
    "image_output_tokens",
    "audio_input_tokens",
    "audio_output_tokens",
    "video_input_tokens",
    "requests",
    "images",
    "audio_ms",
    "music_ms",
    "video_ms",
    "characters",
    "web_search_calls",
    "code_interpreter_sessions",
    "file_search_calls",
    "search_units",
    "pages",
  ] as const;
  const rates: Record<string, { numerator: string; denominator: string }> = {};
  const usage: Record<string, string> = {};
  for (let i = 0; i < unitDims.length; i++) {
    const dim = unitDims[i]!;
    if (i < 19) {
      rates[dim] = { numerator: "500000000", denominator: "1" };
      usage[dim] = "999999";
    } else {
      rates[dim] = { numerator: "1", denominator: "1" };
      usage[dim] = "1";
    }
  }
  for (const size of [17, 18, 19, 20, 21]) {
    for (const remainder of [1n, 2n, 3n]) {
      const dims = unitDims.slice(0, size);
      const scale = 500000000n;
      const count = 999999n;
      const variantRates = Object.fromEntries(
        dims.map((dim, index) => [
          dim,
          { numerator: String(index === size - 1 ? 1n : scale), denominator: "1" },
        ]),
      );
      const variantUsage = Object.fromEntries(
        dims.map((dim, index) => [dim, String(index === size - 1 ? remainder : count)]),
      );
      const amount = cost(variantUsage, { currency: "USD", rates: variantRates });
      expect(amount, `size=${size} remainder=${remainder}`).toBe(
        String(BigInt(size - 1) * scale * count + remainder),
      );
    }
  }
  const pricing = { currency: "USD", rates };
  expect(flatCostAtoms(usage, pricing)).toBe(9499990500000002n);
});
