import { describe, expect, test } from "bun:test";
import {
  DEFAULT_CURRENCY_DECIMALS,
  DomainError,
  MAX_SAFE_TPM_LIMIT,
  compileRatingPlan,
  compileSnapshot,
  evaluateCompiledSnapshotInternal,
  quoteCompiledSnapshotReservation,
  resolvePricingSnapshot,
  type RateCard,
} from "../index.ts";

const RATED_AT = "2026-12-22T12:00:00.000Z";

describe("kernel boundary and exception security regressions", () => {
  for (const depth of [6, 8, 10, 14])
    test(`BV-15 repeated-squaring depth ${depth} is rejected by valuation and reservation`, () => {
      const lines: string[] = ["a0 = (input_tokens + 1000000) * (input_tokens + 1000000)"];
      for (let i = 1; i <= depth; i++) {
        lines.push(`a${i} = a${i - 1} * a${i - 1}`);
      }
      lines.push(`total = a${depth}`);
      const card: RateCard = {
        id: "rc-formula-blowup",
        side: "CUSTOMER",
        currency: "USD",
        basis: "PROVIDER_USAGE",
        model: "blowup-model",
        operation: "*",
        rates: {},
        ceilings: { input_tokens: "2000000", output_tokens: "1000" },
        formula: {
          version: 1,
          mode: "expression",
          expr: lines.join("\n"),
        },
      };
      const plan = compileRatingPlan({
        rateCards: [card],
        currencyDecimals: DEFAULT_CURRENCY_DECIMALS,
      });
      const snap = compileSnapshot(
        resolvePricingSnapshot(plan, {
          side: "CUSTOMER",
          model: "blowup-model",
          operation: "chat",
          currency: "USD",
          rated_at: RATED_AT,
        }),
      );

      const started = performance.now();
      expect(() => evaluateCompiledSnapshotInternal(snap, { input_tokens: "1000000" })).toThrow(
        DomainError,
      );
      try {
        evaluateCompiledSnapshotInternal(snap, { input_tokens: "1000000" });
      } catch (error) {
        expect(error).toBeInstanceOf(DomainError);
        expect((error as DomainError).code).toBe("invalid_formula");
      }

      expect(() =>
        quoteCompiledSnapshotReservation(
          snap,
          {
            estimatedInputTokens: 1_000_000,
          },
          1000,
        ),
      ).toThrow(DomainError);
      expect(performance.now() - started).toBeLessThan(1000);
    });

  test("symptom BV-09: MAX_SAFE_TPM_LIMIT is the exact IEEE-754 Lua 60000x safe ceiling", () => {
    const MAX_SAFE_DOUBLE_INT = 9_007_199_254_740_991n;
    expect(MAX_SAFE_TPM_LIMIT * 60_000n).toBeLessThanOrEqual(MAX_SAFE_DOUBLE_INT);
    expect((MAX_SAFE_TPM_LIMIT + 1n) * 60_000n).toBeGreaterThan(MAX_SAFE_DOUBLE_INT);
  });
});
