import { expect, test } from "bun:test";
import { parsePlatformSettings } from "../snapshot-parse.ts";

test("billing policy settings apply within range and fall back to the defaults otherwise", () => {
  const load = (rows: readonly { key: string; value: unknown }[]) => {
    const settings = parsePlatformSettings(rows);
    return [
      settings.reservationInputSafetyBps,
      settings.reservationMinOutputTokens,
      settings.unpaidOrgMaxConcurrency,
      settings.unpaidOrgStrictInput,
    ];
  };
  expect(
    load([
      { key: "reservation_input_safety_bps", value: 15_000 },
      { key: "reservation_min_output_tokens", value: 64 },
      { key: "unpaid_org_max_concurrency", value: 0 },
      { key: "unpaid_org_strict_input", value: false },
    ]),
  ).toEqual([15_000, 64, 0, false]);
  expect(
    load([
      { key: "reservation_input_safety_bps", value: 9_999 },
      { key: "reservation_min_output_tokens", value: "abc" },
      { key: "unpaid_org_max_concurrency", value: -1 },
      { key: "unpaid_org_strict_input", value: "no" },
    ]),
  ).toEqual([10_000, 512, 3, true]);
});

test.each([
  [0, 0],
  [256, 256],
  [16_384, 16_384],
  [255, 1_024],
  [16_385, 1_024],
  [-1, 1_024],
  ["abc", 1_024],
])("an output segment of %p loads as %d tokens", (value, expected) => {
  expect(
    parsePlatformSettings([{ key: "reservation_output_segment_tokens", value }])
      .reservationOutputSegmentTokens,
  ).toBe(expected);
});

test.each([
  ["overdraft_limit_by_currency", { USD: "abc" }, { limit: 0n }],
  ["overdraft_limit_by_currency", "abc", { limit: undefined }],
  ["overdraft_limit_by_currency", { USD: "500000000" }, { limit: 500_000_000n }],
  ["overdraft_topup_ratio_bps", 5_001, { ratio: 0 }],
  ["overdraft_topup_ratio_bps", 1_000, { ratio: 1_000 }],
  ["overdraft_topup_hold_days", -1, { days: 180 }],
  ["overdraft_topup_hold_days", 0, { days: 0 }],
  ["overdraft_daily_new_debt_limit_usd_atoms", "abc", { newDebt: 0n }],
  ["overdraft_daily_new_debt_limit_usd_atoms", "10000000000001", { newDebt: 0n }],
  ["overdraft_daily_new_debt_limit_usd_atoms", "300000000", { newDebt: 300_000_000n }],
])("%s set to %p never loosens the overdraft by mistake", (key, value, expected) => {
  const { overdraft } = parsePlatformSettings([{ key, value }]);
  expect({
    limit: overdraft.limitAtomsByCurrency.get("USD"),
    ratio: overdraft.topupRatioBps,
    days: overdraft.topupHoldDays,
    newDebt: overdraft.dailyNewDebtLimitUsdAtoms,
  }).toEqual({ limit: undefined, ratio: 2_000, days: 7, newDebt: 20_000_000_000n, ...expected });
});
