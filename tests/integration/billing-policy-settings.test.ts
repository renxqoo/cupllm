import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type BillingAccuracyFixture,
  chatAnswer,
  startBillingAccuracyFixture,
} from "./billing-accuracy-fixture.ts";
import { waitFor } from "./v6-test-infra.ts";

let fx: BillingAccuracyFixture;
let gateways = 0;

beforeAll(async () => {
  fx = await startBillingAccuracyFixture([
    { name: "chat-m", preset: "deepseek" },
    { name: "claude-m", preset: "anthropic", contextWindow: 200_000 },
  ]);
}, 60_000);

afterAll(async () => {
  await fx?.stop();
}, 30_000);

const messages = [{ role: "user", content: "hi" }];

async function withSetting(key: string, value: unknown): Promise<string> {
  await fx.setSetting(key, value);
  const baseUrl = await fx.startGateway(`gw-policy-${++gateways}`);
  await fx.db`DELETE FROM public.platform_settings WHERE key = ${key}`;
  return baseUrl;
}

async function admittedTogether(rawKey: string, count: number, baseUrl?: string) {
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  fx.upstream.calls.length = 0;
  fx.upstream.reply = () => gate.then(() => chatAnswer(null));
  let refused = 0;
  const requests = Array.from({ length: count }, async () => {
    const response = await fx.send(
      rawKey,
      { model: "chat-m", messages, max_tokens: 10 },
      baseUrl ? { baseUrl } : {},
    );
    await response.text();
    if (response.status !== 200) refused++;
    return response.status;
  });
  await waitFor(async () => (fx.upstream.calls.length + refused === count ? true : null));
  open();
  return (await Promise.all(requests)).sort();
}

describe("organizations that never paid", () => {
  test("symptom: a free account could run as many requests at once as a paying one", async () => {
    const unpaid = await fx.seedUnpaidCustomer(1_000_000_000n);
    expect(await admittedTogether(unpaid.rawKey, 4)).toEqual([200, 200, 200, 429]);
    const paid = await fx.seedCustomer();
    expect(await admittedTogether(paid.rawKey, 4)).toEqual([200, 200, 200, 200]);
  });

  test("a limit of zero leaves their concurrency to the organization", async () => {
    const baseUrl = await withSetting("unpaid_org_max_concurrency", 0);
    const { rawKey } = await fx.seedUnpaidCustomer(1_000_000_000n);
    expect(await admittedTogether(rawKey, 4, baseUrl)).toEqual([200, 200, 200, 200]);
  });

  const linkedDocument = (rawKey: string, baseUrl?: string) =>
    fx.send(
      rawKey,
      {
        model: "claude-m",
        max_tokens: 10,
        messages: [
          {
            role: "user",
            content: [
              { type: "document", source: { type: "url", url: "https://files.test/a.pdf" } },
            ],
          },
        ],
      },
      { path: "/v1/messages", ...(baseUrl ? { baseUrl } : {}) },
    );
  const claudeAnswer = () =>
    Response.json({
      id: "msg",
      type: "message",
      role: "assistant",
      model: "m",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 100_000, output_tokens: 10 },
    });

  test("symptom: a linked file of unknown size overdrew a free account", async () => {
    fx.upstream.calls.length = 0;
    fx.upstream.reply = claudeAnswer;
    const short = await fx.seedUnpaidCustomer(600_149_999n);
    expect((await linkedDocument(short.rawKey)).status).toBe(402);
    expect(fx.upstream.calls).toHaveLength(0);

    const exact = await fx.seedUnpaidCustomer(600_150_000n);
    const response = await linkedDocument(exact.rawKey);
    expect(response.status, await response.text()).toBe(200);
    const [row] = await fx.chargesOnceSettled(exact.orgId);
    expect(row).toMatchObject({ customer: "300150000" });
    await fx.expectBooksBalanced();
  });

  test("a paying customer, or the switch turned off, reserves the ordinary estimate", async () => {
    fx.upstream.reply = claudeAnswer;
    const paid = await fx.seedCustomer(100_000_000n);
    expect((await linkedDocument(paid.rawKey)).status).toBe(200);
    const baseUrl = await withSetting("unpaid_org_strict_input", false);
    const unpaid = await fx.seedUnpaidCustomer(100_000_000n);
    expect((await linkedDocument(unpaid.rawKey, baseUrl)).status).toBe(200);
  });
});

describe("reservation settings", () => {
  test("the minimum useful output decides whether a short balance is refused or capped", async () => {
    const ask = (rawKey: string, baseUrl?: string) =>
      fx.send(rawKey, { model: "chat-m", messages, max_tokens: 1_000 }, baseUrl ? { baseUrl } : {});
    fx.upstream.reply = () => chatAnswer(null);
    const refused = await fx.seedCustomer(4_527_000n);
    expect((await ask(refused.rawKey)).status).toBe(402);

    const baseUrl = await withSetting("reservation_min_output_tokens", 300);
    fx.upstream.calls.length = 0;
    const capped = await fx.seedCustomer(4_527_000n);
    expect((await ask(capped.rawKey, baseUrl)).status).toBe(200);
    expect(fx.upstream.calls[0]!.body.max_tokens).toBe(300);
  });

  test("the input multiplier raises what a request must be able to pay", async () => {
    const baseUrl = await withSetting("reservation_input_safety_bps", 20_000);
    const ask = (rawKey: string) =>
      fx.send(rawKey, { model: "chat-m", messages, max_tokens: 10 }, { baseUrl });
    fx.upstream.reply = () => chatAnswer(null);
    expect((await ask((await fx.seedCustomer(203_999n)).rawKey)).status).toBe(402);
    expect((await ask((await fx.seedCustomer(204_000n)).rawKey)).status).toBe(200);
  });
});
