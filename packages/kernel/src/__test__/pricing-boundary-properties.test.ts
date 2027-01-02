import { describe, expect, test } from "bun:test";
import { forEachSeed } from "../../../../tests/support/random.ts";
import {
  applyCostMultiplierBps,
  applyUsdAtomRate,
  compileRatingPlan,
  compileSnapshot,
  DEFAULT_CURRENCY_DECIMALS,
  DomainError,
  evaluateCompiledSnapshotInternal,
  exceedsVisibleInputCeiling,
  extractCustomMetrics,
  hydrateModifierMatch,
  MAX_ATOMS,
  previewAndValidateFormula,
  quoteCompiledSnapshotReservation,
  resolvePricingSnapshot,
  UNIT_RATIONAL,
  type PricingModelSpec,
  type RateCard,
} from "../index.ts";

const RATED_AT = "2026-12-28T00:00:00.000Z";

function compileCard(card: RateCard) {
  const plan = compileRatingPlan({
    rateCards: [card],
    currencyDecimals: DEFAULT_CURRENCY_DECIMALS,
  });
  return compileSnapshot(
    resolvePricingSnapshot(plan, {
      side: card.side,
      model: card.model ?? "m",
      operation: card.operation === "*" || card.operation === undefined ? "chat" : card.operation,
      currency: card.currency,
      rated_at: RATED_AT,
    }),
  );
}

describe("response extractor defaults", () => {
  const ceiling = "1.000000000000000001";
  const formula = (default_value: string) =>
    ({
      version: 1,
      mode: "expression",
      expr: "custom.units * 0.01",
      custom_extractors: [
        { name: "units", source: "response", path: "units", ceiling, default_value },
      ],
    }) as const;
  const context = { side: "CUSTOMER", currency: "USD", operation: "chat" } as const;
  const spec = formula("1.000000000000000002");
  test("preview rejects a default above its ceiling even when both round to the same charge", () => {
    expect(previewAndValidateFormula({ ...context, spec: formula(ceiling) }).valid).toBe(true);
    expect(previewAndValidateFormula({ ...context, spec }).valid).toBe(false);
  });

  test("a published card still loads and rejects the excessive default only when used", () => {
    const published = compileCard({
      ...context,
      id: "historical-default",
      basis: "PROVIDER_USAGE",
      rates: {},
      ceilings: {},
      formula: spec,
    });
    const charge = (payload: unknown) =>
      evaluateCompiledSnapshotInternal(
        published,
        {},
        {
          customMetrics: extractCustomMetrics(payload, spec.custom_extractors, "response"),
        },
      ).total_atoms;
    expect(charge({ units: "1" })).toBe(10_000_000n);
    expect(() => charge({})).toThrow(expect.objectContaining({ code: "billing_ceiling" }));
  });
});

describe("Kernel pricing boundary properties and regressions", () => {
  test("symptom: fast-linear evaluation clamps overflow above MAX_ATOMS instead of throwing RangeError", () => {
    const snap = compileCard({
      id: "rc-fast-overflow",
      side: "CUSTOMER",
      currency: "USD",
      basis: "PROVIDER_USAGE",
      model: "m-fast",
      operation: "chat",
      rates: {
        input_tokens: { numerator: "1000000000", denominator: "1" },
        output_tokens: { numerator: "1", denominator: "1" },
      },
      ceilings: {},
      max_charge_atoms: "1000000000",
    });

    expect(
      evaluateCompiledSnapshotInternal(snap, {
        input_tokens: "100",
        output_tokens: "1",
      }).total_atoms,
    ).toBe(1_000_000_000n);

    const edge = (10n ** 38n - 1n) / 1_000_000_000n;
    for (const tokens of [edge - 1n, edge]) {
      expect(
        evaluateCompiledSnapshotInternal(snap, { input_tokens: String(tokens), output_tokens: "0" })
          .total_atoms,
      ).toBe(1_000_000_000n);
    }
    for (const tokens of [edge + 1n, edge + 2n, 10n ** 38n - 1n]) {
      expect(() =>
        evaluateCompiledSnapshotInternal(snap, {
          input_tokens: String(tokens),
          output_tokens: "0",
        }),
      ).toThrow(RangeError);
    }
  });

  test("property: reservation and settlement reject overflow before clamping for rational tariffs", async () => {
    await forEachSeed(32, (random) => {
      const tokens = random.int(10_000, 1_000_000);
      const denominator = BigInt(random.int(2, 9999));
      const lastValid = ((10n ** 38n - 1n) * denominator) / BigInt(tokens);
      for (const numerator of [lastValid, lastValid + 1n]) {
        const snap = compileCard({
          id: "rational-overflow",
          side: "CUSTOMER",
          currency: "USD",
          basis: "PROVIDER_USAGE",
          rates: {
            input_tokens: { numerator: String(numerator), denominator: String(denominator) },
            output_tokens: { numerator: "1", denominator: "1" },
          },
          ceilings: { input_tokens: String(tokens), output_tokens: "1" },
          max_charge_atoms: "17",
        });
        const usage = { input_tokens: String(tokens), output_tokens: "0" };
        for (const amount of [
          () =>
            BigInt(
              quoteCompiledSnapshotReservation(snap, { estimatedInputTokens: tokens }, 0)
                .amount_atoms,
            ),
          () => evaluateCompiledSnapshotInternal(snap, usage).total_atoms,
          () =>
            evaluateCompiledSnapshotInternal(snap, usage, { collectBreakdown: true }).total_atoms,
        ]) {
          if (numerator === lastValid) expect(amount()).toBe(17n);
          else expect(amount).toThrow(RangeError);
        }
      }
    });
  });

  test("symptom: exceedsVisibleInputCeiling silently passes non-safe-integer visibleTokens", () => {
    expect(exceedsVisibleInputCeiling("1000", 1000)).toBe(false);
    expect(exceedsVisibleInputCeiling("1000", 1001)).toBe(true);
    for (const invalid of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => exceedsVisibleInputCeiling("1000", invalid)).toThrow(DomainError);
    }
  });

  test("symptom: quoteCompiledSnapshotReservation accepts non-positive or non-integer images", () => {
    const snap = compileCard({
      id: "rc-img",
      side: "CUSTOMER",
      currency: "USD",
      basis: "PROVIDER_USAGE",
      model: "m-img",
      operation: "images",
      rates: { images: { numerator: "50000000", denominator: "1" } },
      ceilings: {},
    });
    expect(BigInt(quoteCompiledSnapshotReservation(snap, { images: 2 }, 0).amount_atoms)).toBe(
      100_000_000n,
    );
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5]) {
      expect(() => quoteCompiledSnapshotReservation(snap, { images: bad }, 0)).toThrow(DomainError);
    }
  });

  test("symptom: formula reservation skips explicit dimension ceilings, treats null authorizedHostedTools as wildcard, and mis-bounds req.output_bound", () => {
    const snap = compileCard({
      id: "rc-formula-bounds",
      side: "CUSTOMER",
      currency: "USD",
      basis: "PROVIDER_USAGE",
      model: "m-formula",
      operation: "chat",
      rates: {},
      ceilings: {
        input_tokens: "10000",
        output_tokens: "1000",
        characters: "100",
        images: "4",
        pages: "5",
        search_units: "3",
        audio_seconds: "10",
        video_seconds: "10",
        audio_ms: "1000",
        music_ms: "1000",
        video_ms: "1000",
        web_search_calls: "2",
      },
      formula: {
        version: 1,
        mode: "expression",
        expr: "characters + images + pages + search_units + audio_seconds + video_seconds + audio_ms + music_ms + video_ms + web_search_calls + custom.custom_x",
        custom_extractors: [
          {
            name: "custom_x",
            source: "request",
            path: "x",
            default_value: "0",
            ceiling: "5",
          },
        ],
      },
    });

    expect(
      BigInt(
        quoteCompiledSnapshotReservation(
          snap,
          {
            inputCharacters: "100",
            images: 4,
            pages: 5,
            searchUnits: 3,
            durationSeconds: { audio_seconds: "10", video_seconds: "10" },
            durationMs: { audio_ms: 1000, music_ms: 1000, video_ms: 1000 },
            authorizedHostedTools: new Set(["web_search_calls"]),
            maxToolCalls: { web_search_calls: 2 },
            customMetrics: { custom_x: "5" },
          },
          100,
        ).amount_atoms,
      ),
    ).toBeGreaterThan(0n);

    const overCeilingCases = [
      { inputCharacters: "101" },
      { images: 5 },
      { pages: 6 },
      { searchUnits: 4 },
      { durationSeconds: { audio_seconds: "10.1" } },
      { durationSeconds: { video_seconds: "11" } },
      { durationMs: { audio_ms: 1001 } },
      { durationMs: { music_ms: 1001 } },
      { durationMs: { video_ms: 1001 } },
      {
        authorizedHostedTools: new Set(["web_search_calls"] as const),
        maxToolCalls: { web_search_calls: 3 },
      },
      { customMetrics: { custom_x: "6" } },
      { estimatedInputTokens: Number.NaN },
      { estimatedInputTokens: -1 },
      { estimatedInputTokens: 1.5 },
    ];
    for (const measurement of overCeilingCases) {
      expect(() => quoteCompiledSnapshotReservation(snap, measurement, 100)).toThrow(DomainError);
    }

    const hostedOnlySnap = compileCard({
      id: "rc-hosted-null",
      side: "CUSTOMER",
      currency: "USD",
      basis: "PROVIDER_USAGE",
      model: "m-hosted",
      operation: "chat",
      rates: {},
      ceilings: { web_search_calls: "10" },
      formula: { version: 1, mode: "expression", expr: "web_search_calls * 1" },
    });
    expect(
      BigInt(
        quoteCompiledSnapshotReservation(hostedOnlySnap, { authorizedHostedTools: null }, 0)
          .amount_atoms,
      ),
    ).toBe(0n);
    expect(
      BigInt(
        quoteCompiledSnapshotReservation(hostedOnlySnap, { authorizedHostedTools: undefined }, 0)
          .amount_atoms,
      ),
    ).toBe(10_000_000_000n);
  });

  test("property: formula req.output_bound reservation covers settlement for ceiling, multi-candidate, and negative-coefficient formulas (40 seeds)", async () => {
    const negCoeffSnap = compileCard({
      id: "rc-out-neg",
      side: "CUSTOMER",
      currency: "USD",
      basis: "PROVIDER_USAGE",
      model: "m-neg",
      operation: "chat",
      rates: {},
      ceilings: { output_tokens: "1000" },
      formula: {
        version: 1,
        mode: "expression",
        expr: "max(0, 5000 - req.output_bound) / 1000",
      },
    });
    const ceilingHeld = BigInt(
      quoteCompiledSnapshotReservation(negCoeffSnap, {}, "ceiling").amount_atoms,
    );
    const settledAtZero = evaluateCompiledSnapshotInternal(negCoeffSnap, {
      output_tokens: "0",
    }).total_atoms;
    expect(ceilingHeld).toBeGreaterThanOrEqual(settledAtZero);
    expect(ceilingHeld).toBe(5_000_000_000n);

    const linearSnap = compileCard({
      id: "rc-out-cand",
      side: "CUSTOMER",
      currency: "USD",
      basis: "PROVIDER_USAGE",
      model: "m-cand",
      operation: "chat",
      rates: {},
      ceilings: { output_tokens: "10000" },
      formula: {
        version: 1,
        mode: "expression",
        expr: "req.output_bound / 1000 + output_tokens * 2 / 1000000",
      },
    });
    await forEachSeed(40, (random) => {
      const bound = random.int(1, 2000);
      const candidates = random.int(1, 4);
      const totalBound = bound * candidates;
      const actualOut = random.int(0, totalBound);
      const held = BigInt(
        quoteCompiledSnapshotReservation(
          linearSnap,
          {
            candidates,
            requestMetrics: { output_bound: "0" },
          },
          bound,
        ).amount_atoms,
      );
      const charged = evaluateCompiledSnapshotInternal(
        linearSnap,
        { output_tokens: String(actualOut) },
        { outputBound: totalBound, requestMetrics: { output_bound: "0" } },
      ).total_atoms;
      expect(held).toBeGreaterThanOrEqual(charged);
    });
  });

  test("symptom: applyCostMultiplierBps and applyUsdAtomRate bypass negative or non-integer guards via short-circuits", () => {
    expect(applyCostMultiplierBps(100n, -500)).toBe(0n);
    expect(applyCostMultiplierBps(0n, 10_000)).toBe(0n);
    for (const badBps of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => applyCostMultiplierBps(0n, badBps)).toThrow(RangeError);
      expect(() => applyCostMultiplierBps(100n, badBps)).toThrow(RangeError);
    }
    expect(() => applyCostMultiplierBps(-1n, 10_000)).toThrow(RangeError);
    expect(() => applyCostMultiplierBps(-1n, 5_000)).toThrow(RangeError);

    expect(applyUsdAtomRate(0n, UNIT_RATIONAL)).toBe(0n);
    expect(applyUsdAtomRate(MAX_ATOMS, UNIT_RATIONAL)).toBe(MAX_ATOMS);
    expect(() => applyUsdAtomRate(-1n, UNIT_RATIONAL)).toThrow(RangeError);
    expect(() => applyUsdAtomRate(MAX_ATOMS + 1n, UNIT_RATIONAL)).toThrow(RangeError);
  });

  test("symptom: hydrateModifierMatch silently downgrades all-invalid or prototype-key attrs to a global wildcard", () => {
    const models = new Map<string, PricingModelSpec>();
    const protoAttrs = JSON.parse('{"__proto__":"x"}') as Record<string, unknown>;
    expect(hydrateModifierMatch({ attrs: protoAttrs }, models)).toBeNull();
    expect(hydrateModifierMatch({ attrs: { constructor: "x" } }, models)).toBeNull();
    expect(hydrateModifierMatch({ attrs: { prototype: "x" } }, models)).toBeNull();
    expect(hydrateModifierMatch({ attrs: { "": "x" } }, models)).toBeNull();
    expect(hydrateModifierMatch({ attrs: { bad: { nested: 1 } } }, models)).toBeNull();
    expect(hydrateModifierMatch({ attrs: { bad: Number.NaN } }, models)).toBeNull();
    expect(hydrateModifierMatch({ attrs: { tier: "pro" } }, models)).toEqual({
      attrs: { tier: "pro" },
    });
  });
});

test("property: explicit reservations cannot miss a price spike between guardrail probes", () => {
  for (const pivot of [299, 300, 301]) {
    const card: RateCard = {
      id: "reserve-spike",
      side: "CUSTOMER",
      currency: "USD",
      basis: "PROVIDER_USAGE",
      rates: {},
      ceilings: { input_tokens: "128000", output_tokens: "16384" },
      formula: {
        version: 1,
        mode: "expression",
        expr: `if(req.output_bound == ${pivot}, 0.50, 0.01)`,
        reserve_expr: "0.02",
      },
    };
    const compiled = compileCard(card);
    for (const bound of [pivot - 1, pivot, pivot + 1]) {
      const quote = quoteCompiledSnapshotReservation(
        compiled,
        { estimatedInputTokens: 100 },
        bound,
      );
      const charge = evaluateCompiledSnapshotInternal(
        compiled,
        { input_tokens: "100", output_tokens: "10" },
        { outputBound: bound },
      );
      expect(charge.total_atoms).toBe(bound === pivot ? 500_000_000n : 10_000_000n);
      expect(BigInt(quote.amount_atoms)).toBe(bound === pivot ? 500_000_000n : 20_000_000n);
    }
  }
});

for (const side of ["CUSTOMER", "SUPPLIER"] as const)
  test.each([
    ["0", 0n, "0.000000000000000001"],
    ["0.000000000000000001", 1n, "0.000000000000000002"],
    ["1.000000000000000001", 10_000_001n, "1.000000000000000002"],
    ["600", 6_000_000_000n, "600.000000000000000001"],
  ] as const)(
    `a ${side} response metric above %s cannot be charged even if rounding hides the excess`,
    (ceiling, expected, above) => {
      const snap = compileCard({
        id: "response-limit",
        side,
        currency: "USD",
        basis: "PROVIDER_USAGE",
        rates: {},
        ceilings: {},
        formula: {
          version: 1,
          mode: "expression",
          expr: "custom.units * 0.01",
          custom_extractors: [{ name: "units", source: "response", path: "units", ceiling }],
        },
      });
      const charge = (units: string) =>
        evaluateCompiledSnapshotInternal(snap, {}, { customMetrics: { units } }).total_atoms;
      expect(charge(ceiling)).toBe(expected);
      expect(() => charge(above)).toThrow(expect.objectContaining({ code: "billing_ceiling" }));
    },
  );
