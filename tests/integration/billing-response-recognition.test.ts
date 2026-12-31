import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type BillingAccuracyFixture,
  chatAnswer,
  startBillingAccuracyFixture,
  USD,
} from "./billing-accuracy-fixture.ts";

let fx: BillingAccuracyFixture;

beforeAll(async () => {
  fx = await startBillingAccuracyFixture([
    { name: "chat-m", preset: "deepseek" },
    { name: "two-channels-m", preset: "deepseek", channels: 2 },
    { name: "yuan-m", preset: "deepseek", supplierCurrency: "CNY" },
  ]);
}, 60_000);

afterAll(async () => {
  await fx?.stop();
}, 30_000);

const messages = [{ role: "user", content: "hi" }];
const usage = {
  prompt_tokens: 1_000,
  completion_tokens: 500,
  total_tokens: 1_500,
  prompt_tokens_details: { cached_tokens: 400 },
};
const htmlPage = () =>
  new Response("<html><body>Bad gateway</body></html>", {
    headers: { "content-type": "text/html" },
  });

const ask = (rawKey: string, model: string, baseUrl?: string) =>
  fx.send(rawKey, { model, messages, max_tokens: 1_000 }, baseUrl ? { baseUrl } : {});

const mislabeled = ["text/plain", "application/octet-stream", "text/html; charset=utf-8"];

describe("an answer is recognised by its content", () => {
  test.each(mislabeled)("a JSON answer labelled %s retains exact usage", async (type) => {
    const { orgId, rawKey } = await fx.seedCustomer();
    fx.upstream.reply = () => chatAnswer(usage, { type });
    const response = await ask(rawKey, "chat-m");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    const [row] = await fx.chargesOnceSettled(orgId);
    expect(row).toMatchObject({ customer: "9420000", supplierUsd: "6280000" });
    await fx.expectBooksBalanced();
  });

  test.each(mislabeled)("a JSON answer labelled %s cannot skip the content guard", async (type) => {
    const { orgId, rawKey } = await fx.seedCustomer();
    const baseUrl = await fx.startGateway("gw-guarded-" + mislabeled.indexOf(type), {
      PII_GUARD_MODE: "block",
    });
    fx.upstream.reply = () => chatAnswer(usage, { type, content: "Card 4111 1111 1111 1111" });
    const response = await ask(rawKey, "chat-m", baseUrl);
    const text = await response.text();
    expect(response.status, text).toBe(400);
    expect(text).toContain("content_blocked");
    expect(text).not.toContain("4111");
    const [row] = await fx.chargesOnceSettled(orgId);
    expect(row).toMatchObject({ customer: "9420000" });
  });

  test("symptom: an HTML error page was delivered and billed as an answer", async () => {
    const { orgId, rawKey } = await fx.seedCustomer();
    fx.upstream.reply = htmlPage;
    const response = await ask(rawKey, "chat-m");
    const text = await response.text();
    expect(response.status).toBe(503);
    expect(text).toContain("invalid_upstream_json");
    expect(await fx.charges(orgId)).toHaveLength(0);
    expect((await fx.quotaGuard.inspectOrgState(orgId))!.reservedAtoms).toBe(0n);
    expect(await fx.cash(orgId)).toBe(USD);
  });

  test("an HTML error page fails over to the next channel", async () => {
    const { orgId, rawKey } = await fx.seedCustomer();
    fx.upstream.calls.length = 0;
    fx.upstream.reply = () => (fx.upstream.calls.length === 1 ? htmlPage() : chatAnswer(usage));
    const response = await ask(rawKey, "two-channels-m");
    expect(response.status, await response.text()).toBe(200);
    const rows = await fx.chargesOnceSettled(orgId);
    expect(rows.map((row) => row.customer)).toEqual(["9420000"]);
  });
});

describe("a supplier cost in another currency", () => {
  test("symptom: a cost without an exchange rate was reported as free", async () => {
    await fx.db`DELETE FROM public.fx_rate_versions WHERE base_currency = 'CNY' OR quote_currency = 'CNY'`;
    const baseUrl = await fx.startGateway("gw-no-rate");
    const counter = 'stg_gateway_unpriced_charges_total{side="supplier"}';
    const before = await fx.metric(counter);
    for (const cached of [0, 1, 400, 999, 1000]) {
      const { orgId, rawKey } = await fx.seedCustomer();
      fx.upstream.reply = () =>
        chatAnswer({ ...usage, prompt_tokens_details: { cached_tokens: cached } });
      const response = await ask(rawKey, "yuan-m", baseUrl);
      expect(response.status, await response.text()).toBe(200);
      const [row] = await fx.chargesOnceSettled(orgId);
      expect(row).toMatchObject({
        customer: String(10500000 - 2700 * cached),
        supplier: String(7000000 - 1800 * cached),
        supplierUsd: "0",
        snapshot: { sc_error: "fx_rate_unavailable" },
      });
    }
    expect(await fx.metric(counter)).toBe(before + 5);
    await fx.expectBooksBalanced();
  });

  test.each([
    [14, 100, "879200"],
    [1, 3, "2093334"],
    [2, 7, "1794286"],
  ] as const)(
    "converting supplier cost at %i/%i rounds up once and leaves the customer charge unchanged",
    async (numerator, denominator, expected) => {
      await fx.db`DELETE FROM public.fx_rate_versions WHERE base_currency = 'CNY' OR quote_currency = 'CNY'`;
      await fx.db`
      INSERT INTO public.fx_rate_versions (base_currency, quote_currency, rate_numerator, rate_denominator, effective_from, source_digest)
      VALUES ('CNY', 'USD', ${numerator}, ${denominator}, '2026-01-01T00:00:00Z'::timestamptz, ${"c".repeat(64)})
    `;
      const baseUrl = await fx.startGateway("gw-rate-" + denominator);
      const { orgId, rawKey } = await fx.seedCustomer();
      fx.upstream.reply = () => chatAnswer(usage);
      expect((await ask(rawKey, "yuan-m", baseUrl)).status).toBe(200);
      const [row] = await fx.chargesOnceSettled(orgId);
      expect(row).toMatchObject({
        customer: "9420000",
        supplier: "6280000",
        supplierUsd: expected,
      });
      expect(row!.snapshot.sc_error).toBeUndefined();
    },
  );
});
