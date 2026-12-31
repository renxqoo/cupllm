import { describe, expect, test } from "bun:test";
import { emptyPlaintextStats, observeUnaryPlaintext } from "@gateway/ai";
import {
  acceptUsage,
  measureDeliveredOutput,
  PLAUSIBLE_DELIVERED_MULTIPLIER,
  PLAUSIBLE_DELIVERED_SLACK,
  plausibleDeliveredOutputLimit,
  type UsageLimits,
} from "../inference/usage-bounds.ts";

function statsFor(content: string) {
  const stats = emptyPlaintextStats();
  observeUnaryPlaintext(stats, "chat", { choices: [{ message: { content } }] });
  return stats;
}

describe("usage-bounds deterministic acceptance rules", () => {
  const limits = { requestedOutput: 50n, modelOutput: 8192n, input: 1000n, estimatedInput: 42n };

  test("BV-03 cached media overlaps cache reads and writes without inflating the context", () => {
    for (const cached of [1, 500, 900, 1000]) {
      for (const key of [
        "cached_input_tokens",
        "cache_write_tokens",
        "cache_write_5m_tokens",
      ] as const) {
        for (const media of [
          "audio_input_tokens",
          "image_input_tokens",
          "video_input_tokens",
        ] as const) {
          const usage = {
            input_tokens: String(1000 - cached),
            [key]: String(cached),
            [media]: "1000",
          };
          expect(acceptUsage(usage, limits, undefined)).toEqual({ usage });
          expect(acceptUsage({ ...usage, [media]: "1001" }, limits, undefined).usage).toEqual({
            input_tokens: "42",
          });
        }
      }
    }
  });

  test("BV-03 plausible text above the requested limit still discards unsupported media charges", () => {
    for (const output of [49, 50, 51, 106]) {
      for (const field of ["audio_output_tokens", "image_output_tokens"] as const) {
        const usage = { output_tokens: String(output), [field]: "5" };
        const deliver = (hasNonTextOutput: boolean) =>
          acceptUsage(usage, limits, undefined, () => ({
            estimated: 17,
            upperBound: 37,
            hasNonTextOutput,
          }));
        expect(deliver(true).usage).toEqual(usage);
        const text = deliver(false);
        expect(text.usage).toEqual({ output_tokens: String(output) });
        expect(text.reported).toEqual(usage);
      }
    }
  });

  test("verifies exact plausibility boundaries, monotonic clamping, hidden reasoning, non-text exemptions, and non-finite guards", () => {
    const answerText = "This is a complete answer with a reasonable number of words in it.";
    const answerStats = statsFor(answerText);
    const measured = measureDeliveredOutput(answerStats);
    expect(measured).toEqual({ estimated: 17, upperBound: 37 });
    expect(plausibleDeliveredOutputLimit(measured.upperBound)).toBe(
      37n * PLAUSIBLE_DELIVERED_MULTIPLIER + PLAUSIBLE_DELIVERED_SLACK,
    );
    expect(plausibleDeliveredOutputLimit(measured.upperBound)).toBe(106n);

    const smallLimit: UsageLimits = {
      requestedOutput: 50n,
      modelOutput: 8_192n,
      input: 128_000n,
      estimatedInput: 10n,
    };
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "106" },
        smallLimit,
        () => 17,
        () => measured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "106" },
      conflict: "output exceeds the requested limit",
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "107", reasoning_tokens: "90" },
        smallLimit,
        () => 17,
        () => measured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "17" },
      conflict: "output exceeds the requested limit and delivered estimate",
      reported: { input_tokens: "10", output_tokens: "107", reasoning_tokens: "90" },
    });

    const standardLimit: UsageLimits = {
      requestedOutput: 1_000n,
      modelOutput: 8_192n,
      input: 128_000n,
      estimatedInput: 10n,
    };
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "1000", reasoning_tokens: "980" },
        standardLimit,
        () => 17,
        () => measured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "1000", reasoning_tokens: "980" },
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "4000", audio_output_tokens: "3980" },
        standardLimit,
        () => 17,
        () => ({ ...measured, hasNonTextOutput: true }),
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "4000", audio_output_tokens: "3980" },
      conflict: "output exceeds the requested limit",
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "4000", audio_output_tokens: "1" },
        standardLimit,
        () => 17,
        () => measured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "17" },
      conflict: "output exceeds the requested limit and delivered estimate",
      reported: { input_tokens: "10", output_tokens: "4000", audio_output_tokens: "1" },
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "4000" },
        { ...standardLimit, hasHostedTools: true },
        () => 17,
        () => measured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "4000" },
      conflict: "output exceeds the requested limit",
    });

    const largeTarget = statsFor("a".repeat(4_004));
    const largeMeasured = measureDeliveredOutput(largeTarget);
    expect(largeMeasured).toEqual({ estimated: 1_001, upperBound: 3_003 });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "1001" },
        standardLimit,
        () => 1_000,
        () => largeMeasured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "1001" },
      conflict: "output exceeds the requested limit",
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "6039" },
        standardLimit,
        () => 1_000,
        () => largeMeasured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "1001" },
      conflict: "output exceeds the requested limit and delivered estimate",
      reported: { input_tokens: "10", output_tokens: "6039" },
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "9000" },
        standardLimit,
        () => 1_000,
        () => largeMeasured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "1001" },
      conflict: "output exceeds the model limit",
      reported: { input_tokens: "10", output_tokens: "9000" },
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "9000" },
        standardLimit,
        () => 1_000,
        () => ({ estimated: 9_000, upperBound: 12_000 }),
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "8192" },
      conflict: "output exceeds the model limit",
      reported: { input_tokens: "10", output_tokens: "9000" },
    });

    const hiddenLimit: UsageLimits = { ...smallLimit, allowsHiddenReasoning: true };
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "3000", reasoning_tokens: "2980" },
        hiddenLimit,
        () => 17,
        () => measured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "3000", reasoning_tokens: "2980" },
      conflict: "output exceeds the requested limit",
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "3000" },
        hiddenLimit,
        () => 17,
        () => measured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "17" },
      conflict: "output exceeds the requested limit and delivered estimate",
      reported: { input_tokens: "10", output_tokens: "3000" },
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "3000", reasoning_tokens: "2893" },
        hiddenLimit,
        () => 17,
        () => measured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "17" },
      conflict: "output exceeds the requested limit and delivered estimate",
      reported: { input_tokens: "10", output_tokens: "3000", reasoning_tokens: "2893" },
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "3000", reasoning_tokens: "2980" },
        smallLimit,
        () => 17,
        () => measured,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "17" },
      conflict: "output exceeds the requested limit and delivered estimate",
      reported: { input_tokens: "10", output_tokens: "3000", reasoning_tokens: "2980" },
    });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "4000" },
        smallLimit,
        () => 0,
        () => ({ estimated: 0, upperBound: 0, hasNonTextOutput: true }),
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "4000" },
      conflict: "output exceeds the requested limit",
    });

    expect(plausibleDeliveredOutputLimit(Number.NaN)).toBe(32n);
    expect(plausibleDeliveredOutputLimit(Number.POSITIVE_INFINITY)).toBe(32n);
    expect(plausibleDeliveredOutputLimit(-5)).toBe(32n);
    expect(
      measureDeliveredOutput({
        asciiChars: 0,
        nonAsciiChars: 0,
        chunks: 1,
        reservedTokens: Number.NaN,
      }),
    ).toEqual({ estimated: 1, upperBound: 1 });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "500" },
        smallLimit,
        () => Number.NaN,
        () => ({ estimated: Number.NaN, upperBound: Number.POSITIVE_INFINITY }),
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "0" },
      conflict: "output exceeds the requested limit and delivered estimate",
      reported: { input_tokens: "10", output_tokens: "500" },
    });

    const shortTarget = statsFor("done");
    const longObserved = statsFor("step ".repeat(400));
    const omittedReasoning = measureDeliveredOutput(shortTarget, longObserved);
    expect(omittedReasoning).toEqual({ estimated: 1, upperBound: 900 });
    expect(
      acceptUsage(
        { input_tokens: "10", output_tokens: "1200" },
        standardLimit,
        () => 1,
        () => omittedReasoning,
      ),
    ).toEqual({
      usage: { input_tokens: "10", output_tokens: "1200" },
      conflict: "output exceeds the requested limit",
    });
  });
});
