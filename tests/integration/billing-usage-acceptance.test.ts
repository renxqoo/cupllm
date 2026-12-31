import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type BillingAccuracyFixture,
  chatAnswer,
  chatStream,
  startBillingAccuracyFixture,
  USD,
} from "./billing-accuracy-fixture.ts";

let fx: BillingAccuracyFixture;

beforeAll(async () => {
  fx = await startBillingAccuracyFixture([
    { name: "chat-m", preset: "deepseek" },
    { name: "costly-m", preset: "deepseek", customerRates: { output: "9000000000" } },
  ]);
}, 60_000);

afterAll(async () => {
  await fx?.stop();
}, 30_000);

function usage(prompt: number, cached: number, output: number) {
  return {
    prompt_tokens: prompt + cached,
    completion_tokens: output,
    total_tokens: prompt + cached + output,
    prompt_tokens_details: { cached_tokens: cached },
  };
}

function reasoningUsage(total: number) {
  return {
    prompt_tokens: 100,
    completion_tokens: 10,
    total_tokens: total,
    completion_tokens_details: { reasoning_tokens: 50 },
  };
}

const genuineOverRequested = `complete answer ${"word ".repeat(800)}`;
const genuineModelLimit = `complete answer ${"word ".repeat(6_000)}`;

const cases = [
  ["A1 ordinary usage", usage(600, 400, 500), 9_420_000n, 6_280_000n, false, undefined],
  [
    "A2 output equal to the requested limit",
    usage(10, 0, 1_000),
    15_030_000n,
    10_020_000n,
    false,
    undefined,
  ],
  [
    "A3 output one above the requested limit with matching content",
    usage(10, 0, 1_001),
    15_045_000n,
    10_030_000n,
    true,
    genuineOverRequested,
  ],
  [
    "A4 output equal to the model limit with matching content",
    usage(10, 0, 8_192),
    122_910_000n,
    81_940_000n,
    true,
    genuineModelLimit,
  ],
  [
    "A4b inflated output equal to the model limit on short content",
    usage(10, 0, 8_192),
    285_000n,
    190_000n,
    true,
    undefined,
  ],
  ["A5 output one above the model limit", usage(10, 0, 8_193), 285_000n, 190_000n, true, undefined],
  [
    "A6 output of a billion tokens",
    usage(10, 0, 1_000_000_000),
    285_000n,
    190_000n,
    true,
    undefined,
  ],
  [
    "A7 output of 10^15 tokens",
    usage(10, 0, 1_000_000_000_000_000),
    285_000n,
    190_000n,
    true,
    undefined,
  ],
  [
    "A8 input equal to the context window",
    usage(600_000, 400_000, 500),
    1_927_500_000n,
    1_285_000_000n,
    false,
    undefined,
  ],
  [
    "A9 input one above the context window",
    usage(600_001, 400_000, 500),
    7_524_000n,
    5_016_000n,
    true,
    undefined,
  ],
  [
    "A10 reasoning reported beside the output",
    reasoningUsage(160),
    1_200_000n,
    800_000n,
    true,
    undefined,
  ],
  [
    "A11 reasoning larger than the output",
    reasoningUsage(110),
    1_050_000n,
    700_000n,
    true,
    undefined,
  ],
] as const;

describe("the charge for an answer follows the usage the upstream could really have produced", () => {
  for (const stream of [false, true])
    test.each(cases)(
      `${stream ? "streamed" : "unary"} %s`,
      async (_name, reported, customer, supplier, conflict, content) => {
        const topup = 10n * USD;
        const { orgId, rawKey } = await fx.seedCustomer(topup);
        fx.upstream.reply = () =>
          stream
            ? chatStream(reported, content)
            : chatAnswer(reported, content !== undefined ? { content } : {});
        const conflicts = await fx.metric("stg_gateway_usage_conflicts_total");

        const response = await fx.send(rawKey, {
          model: "chat-m",
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 1_000,
          stream,
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("complete answer");

        const rows = await fx.chargesOnceSettled(orgId);
        expect(rows.map((row) => [BigInt(row.customer), BigInt(row.supplierUsd)])).toEqual([
          [customer, supplier],
        ]);
        expect(await fx.cash(orgId)).toBe(topup - customer);
        expect((await fx.metric("stg_gateway_usage_conflicts_total")) - conflicts).toBe(
          conflict ? 1 : 0,
        );
        expect(typeof rows[0]!.snapshot?.usage_conflict === "string").toBe(conflict);
        await fx.expectBooksBalanced();
      },
    );

  test.each([1001, 2048, 8192])(
    "property: inflated %i token report cannot exhaust a low balance for the same short stream",
    async (reported) => {
      const topup = 20_000_000n;
      const { orgId, rawKey } = await fx.seedCustomer(topup);
      fx.upstream.reply = () => chatStream(usage(10, 0, reported));
      const conflicts = await fx.metric("stg_gateway_usage_conflicts_total");

      const response = await fx.send(rawKey, {
        model: "chat-m",
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1_000,
        stream: true,
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain("complete answer");
      expect(body).toContain("data: [DONE]");
      expect(body).not.toContain("insufficient_balance");

      const rows = await fx.chargesOnceSettled(orgId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        input: "10",
        output: "17",
        customer: "285000",
        supplierUsd: "190000",
        errorCode: null,
        snapshot: {
          usage_conflict: "output exceeds the requested limit and delivered estimate",
          reported_usage: { input_tokens: "10", output_tokens: String(reported) },
        },
      });
      expect(await fx.cash(orgId)).toBe(topup - 285_000n);
      expect((await fx.metric("stg_gateway_usage_conflicts_total")) - conflicts).toBe(1);
      await fx.expectBooksBalanced();
    },
  );

  test.each([501, 1024, 8192])(
    "property: unrepresentable price for %i output tokens releases the hold with review evidence",
    async (reported) => {
      const topup = 10_000n * USD;
      const { orgId, rawKey } = await fx.seedCustomer(topup);
      fx.upstream.reply = () => chatAnswer(usage(10, 0, reported), { content: genuineModelLimit });
      const unpriced = await fx.metric('stg_gateway_unpriced_charges_total{side="customer"}');

      const response = await fx.send(rawKey, {
        model: "costly-m",
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
      });
      expect(response.status, await response.text()).toBe(200);
      const [row] = await fx.chargesOnceSettled(orgId);
      expect(row).toMatchObject({ customer: "0", snapshot: { rc_error: "cost_out_of_range" } });
      expect(await fx.cash(orgId)).toBe(topup);
      expect(
        (await fx.metric('stg_gateway_unpriced_charges_total{side="customer"}')) - unpriced,
      ).toBe(1);
      await fx.expectBooksBalanced();
    },
  );
});
