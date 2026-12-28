import { describe, expect, test } from "bun:test";
import type { CacheWriteScope, Usage } from "@gateway/ai/values";
import {
  compileFormulaSpec,
  compileRatingPlan,
  compileSnapshot,
  DEFAULT_CURRENCY_DECIMALS,
  evaluateCompiledFormula,
  evaluateCompiledSnapshotInternal,
  getFastLinearPlan,
  normalizeUsageForSnapshot,
  quoteCompiledSnapshotReservation,
  resolvePricingSnapshot,
  tryEvaluateFastLinearAtoms,
  tryEvaluateFastLinearBreakdown,
  tryQuoteFastLinearReservation,
  tryQuoteFastLinearReservationAtoms,
  type FormulaSpec,
  type RateCard,
} from "../index.ts";
import { evaluateStructuredSnapshot } from "../pricing/eval-structured.ts";
import { isAffineNonDecreasingInTextDims } from "../pricing/formula-affine.ts";
import { quoteStructuredReservation } from "../pricing/reserve-structured.ts";
import { createRandom } from "../../../../tests/support/random.ts";

const RATED_AT = "2026-06-01T12:00:00.000Z";

function buildSnapshots() {
  const cliffReasoningCard: RateCard = {
    id: "rc-cliff-reasoning",
    side: "CUSTOMER",
    currency: "CNY",
    basis: "PROVIDER_USAGE",
    model: "cliff-reason",
    operation: "chat",
    rates: {
      input_tokens: { numerator: "3001", denominator: "1000" },
      output_tokens: { numerator: "15007", denominator: "1000" },
      cached_input_tokens: { numerator: "307", denominator: "1000" },
      requests: { numerator: "5000", denominator: "3" },
    },
    reasoning_rate: { numerator: "18013", denominator: "1000" },
    cliff: {
      driver: ["input_tokens", "cached_input_tokens"],
      tiers: [
        {
          min_driver: "0",
          rates: {
            input_tokens: { numerator: "3001", denominator: "1000" },
            output_tokens: { numerator: "15007", denominator: "1000" },
            cached_input_tokens: { numerator: "307", denominator: "1000" },
          },
          reasoning_rate: { numerator: "18013", denominator: "1000" },
        },
        {
          min_driver: "50000",
          rates: {
            input_tokens: { numerator: "6007", denominator: "1000" },
            output_tokens: { numerator: "22511", denominator: "1000" },
            cached_input_tokens: { numerator: "613", denominator: "1000" },
          },
          reasoning_rate: { numerator: "20003", denominator: "1000" },
        },
        {
          min_driver: "200000",
          rates: {
            input_tokens: { numerator: "9001", denominator: "1000" },
            output_tokens: { numerator: "30011", denominator: "1000" },
            cached_input_tokens: { numerator: "907", denominator: "1000" },
          },
          reasoning_rate: { numerator: "35017", denominator: "1000" },
        },
      ],
    },
    ceilings: {
      input_tokens: "1000000",
      output_tokens: "64000",
      cached_input_tokens: "1000000",
      requests: "10",
    },
    min_charge_atoms: "10000",
    max_charge_atoms: "5000000000",
  };

  const splitCacheCliffCard: RateCard = {
    id: "rc-split-cliff",
    side: "CUSTOMER",
    currency: "USD",
    basis: "PROVIDER_USAGE",
    model: "split-cliff",
    operation: "messages",
    rates: {
      input_tokens: { numerator: "3000", denominator: "1" },
      output_tokens: { numerator: "15000", denominator: "1" },
      cached_input_tokens: { numerator: "300", denominator: "1" },
      cache_write_5m_tokens: { numerator: "3750", denominator: "1" },
      cache_write_1h_tokens: { numerator: "6000", denominator: "1" },
    },
    reasoning_rate: { numerator: "12000", denominator: "1" },
    cliff: {
      driver: ["input_tokens", "cache_write_tokens", "output_tokens"],
      tiers: [
        {
          min_driver: "0",
          rates: {},
        },
        {
          min_driver: "100000",
          rates: {
            input_tokens: { numerator: "6000", denominator: "1" },
            output_tokens: { numerator: "22500", denominator: "1" },
            cached_input_tokens: { numerator: "600", denominator: "1" },
            cache_write_5m_tokens: { numerator: "7500", denominator: "1" },
            cache_write_1h_tokens: { numerator: "12000", denominator: "1" },
          },
          reasoning_rate: { numerator: "25000", denominator: "1" },
        },
      ],
    },
    ceilings: {
      input_tokens: "500000",
      output_tokens: "32000",
      cached_input_tokens: "500000",
      cache_write_tokens: "500000",
      cache_write_5m_tokens: "500000",
      cache_write_1h_tokens: "500000",
    },
  };

  const aggCacheNoReadCliffCard: RateCard = {
    id: "rc-agg-noread-cliff",
    side: "CUSTOMER",
    currency: "USD",
    basis: "PROVIDER_USAGE",
    model: "agg-noread-cliff",
    operation: "chat",
    rates: {
      input_tokens: { numerator: "2000", denominator: "1" },
      output_tokens: { numerator: "8000", denominator: "1" },
      cache_write_tokens: { numerator: "2500", denominator: "1" },
    },
    cliff: {
      driver: ["input_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens"],
      tiers: [
        { min_driver: "0", rates: {} },
        {
          min_driver: "30000",
          rates: {
            input_tokens: { numerator: "4000", denominator: "1" },
            output_tokens: { numerator: "16000", denominator: "1" },
            cache_write_tokens: { numerator: "5000", denominator: "1" },
          },
        },
      ],
    },
    ceilings: {
      input_tokens: "200000",
      output_tokens: "16000",
      cache_write_tokens: "200000",
      cache_write_5m_tokens: "200000",
      cache_write_1h_tokens: "200000",
    },
  };

  const plan = compileRatingPlan({
    rateCards: [cliffReasoningCard, splitCacheCliffCard, aggCacheNoReadCliffCard],
    modifiers: [
      {
        id: "mod-1",
        layer: "PRODUCT",
        kind: "MULTIPLIER",
        stacking: "MULTIPLY",
        priority: 10,
        enabled: true,
        match: { side: "CUSTOMER", model: "cliff-reason" },
        multiplier: { numerator: "19", denominator: "20" },
      },
    ],
    fxRates: [
      {
        id: "fx-cny-usd",
        base_currency: "CNY",
        quote_currency: "USD",
        rate: { numerator: "100", denominator: "725" },
      },
    ],
    currencyDecimals: DEFAULT_CURRENCY_DECIMALS,
  });

  const cliffReasonSnap = compileSnapshot(
    resolvePricingSnapshot(plan, {
      side: "CUSTOMER",
      model: "cliff-reason",
      operation: "chat",
      currency: "USD",
      rated_at: RATED_AT,
    }),
  );
  const splitCliffSnap = compileSnapshot(
    resolvePricingSnapshot(plan, {
      side: "CUSTOMER",
      model: "split-cliff",
      operation: "messages",
      currency: "USD",
      rated_at: RATED_AT,
    }),
  );
  const aggNoReadSnap = compileSnapshot(
    resolvePricingSnapshot(plan, {
      side: "CUSTOMER",
      model: "agg-noread-cliff",
      operation: "chat",
      currency: "USD",
      rated_at: RATED_AT,
    }),
  );

  return { cliffReasonSnap, splitCliffSnap, aggNoReadSnap };
}

describe("FastLinearPlan bit-exact equivalence across cliff, reasoning, requests, and reservations", () => {
  const { cliffReasonSnap, splitCliffSnap, aggNoReadSnap } = buildSnapshots();

  test("compiles FastLinearPlan for cliff + reasoning + requests cards", () => {
    expect(getFastLinearPlan(cliffReasonSnap)).not.toBeNull();
    expect(getFastLinearPlan(splitCliffSnap)).not.toBeNull();
    expect(getFastLinearPlan(aggNoReadSnap)).not.toBeNull();
  });

  test("property: tryEvaluateFastLinearBreakdown matches evaluateStructuredSnapshot bit-for-bit across 600 randomized vectors", () => {
    const rng = createRandom(20261227);
    const snaps = [cliffReasonSnap, splitCliffSnap, aggNoReadSnap] as const;

    for (let i = 0; i < 200; i++) {
      const inp = rng.int(0, 260_000);
      const out = rng.int(0, 16_000);
      const reason = rng.int(0, out);
      const cached = rng.int(0, 120_000);
      const w5 = rng.int(0, 80_000);
      const w1h = rng.int(0, 80_000);
      const req = rng.int(1, 5);

      const usages: readonly [typeof cliffReasonSnap, Usage][] = [
        [
          snaps[0],
          {
            input_tokens: String(inp),
            output_tokens: String(out),
            reasoning_tokens: String(reason),
            cached_input_tokens: String(cached),
            requests: String(req),
          },
        ],
        [
          snaps[1],
          i % 2 === 0
            ? {
                input_tokens: String(inp),
                output_tokens: String(out),
                reasoning_tokens: String(reason),
                cached_input_tokens: String(cached),
                cache_write_tokens: String(w5 + w1h),
                cache_write_5m_tokens: String(w5),
                cache_write_1h_tokens: String(w1h),
              }
            : {
                input_tokens: String(inp),
                output_tokens: String(out),
                reasoning_tokens: String(reason),
                cache_write_5m_tokens: String(w5),
                cache_write_1h_tokens: String(w1h),
              },
        ],
        [
          snaps[2],
          {
            input_tokens: String(inp),
            output_tokens: String(out),
            cached_input_tokens: String(cached),
            cache_write_tokens: String(w5 + w1h),
            cache_write_5m_tokens: String(w5),
            cache_write_1h_tokens: String(w1h),
          },
        ],
      ];

      for (const [snap, usage] of usages) {
        const requireRated = i % 3 === 0;
        const fast = tryEvaluateFastLinearBreakdown(snap, usage, {
          requireRatedDimensions: requireRated,
        });
        const slow = evaluateStructuredSnapshot(snap, usage, {
          collectBreakdown: false,
          requireRatedDimensions: requireRated,
        });
        expect(fast).not.toBeNull();
        expect(fast).toEqual(slow);

        const internal = evaluateCompiledSnapshotInternal(snap, usage, {
          collectBreakdown: false,
          requireRatedDimensions: requireRated,
        });
        expect(internal).toEqual(slow);

        const fastAtoms = tryEvaluateFastLinearAtoms(snap, usage);
        const normSlow = evaluateStructuredSnapshot(snap, normalizeUsageForSnapshot(snap, usage), {
          collectBreakdown: false,
          requireRatedDimensions: false,
        });
        expect(fastAtoms).toBe(normSlow.total_atoms);
      }
    }
  });

  test("property: tryEvaluateFastLinearAtoms matches normalized slow path when cache writes omit split fields", () => {
    const cases: readonly [typeof splitCliffSnap, Usage][] = [
      [splitCliffSnap, { input_tokens: "1000", output_tokens: "500", cache_write_tokens: "40000" }],
      [
        splitCliffSnap,
        { input_tokens: "80000", output_tokens: "500", cache_write_tokens: "40000" },
      ],
      [cliffReasonSnap, { input_tokens: "20000", output_tokens: "500", requests: "1" }],
      [cliffReasonSnap, { input_tokens: "210000", output_tokens: "500", requests: "1" }],
    ];
    for (const [snap, usage] of cases) {
      const fast = tryEvaluateFastLinearAtoms(snap, usage);
      expect(fast).not.toBeNull();
      const expected = evaluateStructuredSnapshot(snap, normalizeUsageForSnapshot(snap, usage), {
        collectBreakdown: false,
        requireRatedDimensions: false,
      }).total_atoms;
      expect(fast).toBe(expected);
    }
  });

  test("bails out identically to slow path on missing required evidence and invalid usage", () => {
    expect(
      tryEvaluateFastLinearBreakdown(
        cliffReasonSnap,
        { input_tokens: "100", output_tokens: "50", requests: "1" },
        { requireRatedDimensions: true },
      ),
    ).toBeNull();
    expect(() =>
      evaluateCompiledSnapshotInternal(
        cliffReasonSnap,
        { input_tokens: "100", output_tokens: "50", requests: "1" },
        { requireRatedDimensions: true },
      ),
    ).toThrow();

    expect(
      tryEvaluateFastLinearBreakdown(
        cliffReasonSnap,
        { input_tokens: "100", output_tokens: "50", reasoning_tokens: "10" },
        { requireRatedDimensions: true },
      ),
    ).toBeNull();
    expect(() =>
      evaluateCompiledSnapshotInternal(
        cliffReasonSnap,
        { input_tokens: "100", output_tokens: "50", reasoning_tokens: "10" },
        { requireRatedDimensions: true },
      ),
    ).toThrow();

    expect(
      tryEvaluateFastLinearBreakdown(splitCliffSnap, {
        input_tokens: "100",
        output_tokens: "50",
        cache_write_tokens: "500",
      }),
    ).toBeNull();
    expect(() =>
      evaluateCompiledSnapshotInternal(splitCliffSnap, {
        input_tokens: "100",
        output_tokens: "50",
        cache_write_tokens: "500",
      }),
    ).toThrow();
  });

  test("property: tryQuoteFastLinearReservation matches quoteStructuredReservation bit-for-bit across 300 randomized vectors", () => {
    const rng = createRandom(20261228);
    const scopes: readonly CacheWriteScope[] = ["none", "5m", "any"];
    const snaps = [cliffReasonSnap, splitCliffSnap, aggNoReadSnap] as const;

    for (let i = 0; i < 100; i++) {
      const estIn = rng.int(1, 180_000);
      const outBound = rng.int(0, 16_000);
      const candidates = rng.int(1, 4);
      const cacheWrites = scopes[i % scopes.length]!;
      const measurement = {
        estimatedInputTokens: estIn,
        visibleInputTokens: estIn,
        candidates,
        cacheWrites,
        tokenizerBoundApplied: i % 2 === 0,
      };
      for (const snap of snaps) {
        const fast = tryQuoteFastLinearReservation(snap, measurement, outBound);
        const fastAtoms = tryQuoteFastLinearReservationAtoms(snap, measurement, outBound);
        const slow = quoteStructuredReservation(snap, measurement, outBound);
        const quoted = quoteCompiledSnapshotReservation(snap, measurement, outBound);

        expect(fast).not.toBeNull();
        expect(fastAtoms).toBe(BigInt(slow.amount_atoms));
        expect(fast!.amount_atoms).toBe(slow.amount_atoms);
        expect(fast!.matched_cliff_tier_index).toBe(slow.matched_cliff_tier_index);
        expect(fast!.text_input_source).toBe(slow.text_input_source);
        expect(quoted.amount_atoms).toBe(slow.amount_atoms);

        const realized = evaluateStructuredSnapshot(snap, fast!.worst_case_usage, {
          forcedCliffTierIndex: fast!.matched_cliff_tier_index,
          collectBreakdown: false,
          skipRequiredTokenCheck: true,
        });
        expect(realized.total_atoms).toBe(BigInt(fast!.amount_atoms));
      }
    }
  });

  test("caches CompiledFormulaSpec per FormulaSpec and side, precomputes affineness, and evaluates locals via slot array", () => {
    const spec: FormulaSpec = {
      version: 1,
      mode: "expression",
      expr: [
        "in_cost = input_tokens * 3 / 1000000",
        "out_cost = output_tokens * 15 / 1000000",
        "sub = in_cost + out_cost",
        "sub + max(0, cached_input_tokens * 3 / 10000000)",
      ].join("\n"),
    };
    const first = compileFormulaSpec(spec, "CUSTOMER");
    const second = compileFormulaSpec(spec, "CUSTOMER");
    const supplier = compileFormulaSpec(spec, "SUPPLIER");

    expect(second).toBe(first);
    expect(supplier).not.toBe(first);
    expect(first.expr.localCount).toBe(3);
    expect(isAffineNonDecreasingInTextDims(first.expr)).toBe(true);

    const evaluated = evaluateCompiledFormula(
      first.expr,
      {
        usage: {
          input_tokens: "1000000",
          output_tokens: "1000000",
          cached_input_tokens: "1000000",
        },
      },
      true,
    );
    expect(evaluated.totalMajor).toEqual({ numerator: 183n, denominator: 10n });
    expect(evaluated.terms.map((t) => t.name)).toEqual(["in_cost", "out_cost", "sub"]);
  });
});
