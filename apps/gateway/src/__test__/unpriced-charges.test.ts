import { afterEach, expect, test } from "bun:test";
import type { SettlementItem } from "@gateway/billing";
import { compileRatingPlan, type RateCard } from "@gateway/kernel";
import { backfillCardCeilings } from "../pricing.ts";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

const NEGATIVE = "input_tokens * 0.001 - output_tokens * 0.001";
const RATES = {
  input_tokens: { numerator: "2000", denominator: "1" },
  output_tokens: { numerator: "4000", denominator: "1" },
};
const scenarios = [false, true].flatMap((stream) =>
  [11, 50, 101].map((output) => ({
    stream,
    output,
  })),
);
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function answer(isStream: boolean, output: number): Response {
  const usage = { prompt_tokens: 10, completion_tokens: output, total_tokens: 10 + output };
  const base = { id: "cmpl-1", created: 1, model: "gpt-4o" };
  if (!isStream)
    return Response.json({
      ...base,
      object: "chat.completion",
      choices: [
        { index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" },
      ],
      usage,
    });
  return new Response(
    new ReadableStream({
      start(controller) {
        const send = (data: string) =>
          controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
        const chunk = (fields: object) =>
          send(JSON.stringify({ ...base, object: "chat.completion.chunk", ...fields }));
        const delta = { role: "assistant", content: "Hello" };
        chunk({ choices: [{ index: 0, delta, finish_reason: null }] });

        chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
        send("[DONE]");
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function ask(brokenSide: "SUPPLIER" | "CUSTOMER", isStream: boolean, output: number) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => answer(isStream, output),
  });
  const fx = makeGatewayUnitFixture({ upstreamBaseUrl: `http://127.0.0.1:${server.port}/v1` });
  cleanups.push(() => {
    fx.close();
    server.stop(true);
  });
  const card = (side: "SUPPLIER" | "CUSTOMER") =>
    backfillCardCeilings(
      {
        id: side,
        side,
        currency: "USD",
        basis: "PROVIDER_USAGE",
        model: "gpt-4o",
        operation: "*",
        ceilings: {},
        rates: side === brokenSide ? {} : RATES,
        ...(side === brokenSide
          ? {
              formula: { version: 1, mode: "expression", expr: NEGATIVE, reserve_expr: "0.01" },
            }
          : {}),
      } as unknown as RateCard,
      fx.model,
    );
  const pricingPlan = compileRatingPlan({
    rateCards: [card("SUPPLIER"), card("CUSTOMER")],
    modifiers: [],
    currencyDecimals: fx.snapshot.currencyDecimals,
  });
  const snapshot = { ...fx.snapshot, pricingPlan };
  const charges: SettlementItem[] = [];
  const response = await proxyInferenceRequest({
    deps: {
      ...fx.deps,
      snapshotStore: { ...fx.deps.snapshotStore, get: () => snapshot },
      settlementBatcher: {
        submit(item) {
          charges.push(item);
          return fx.deps.settlementBatcher.submit(item);
        },
        databaseReady: async () => true,
        checkpoint: async () => true,
        drain: async () => undefined,
      },
    },
    operation: "chat",
    request: new Request("http://gw.local/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        stream: isStream,
        messages: [{ role: "user", content: "hi" }],
      }),
    }),
  });
  const body = await response.text();
  return { status: response.status, body, charges, metrics: fx.deps.metrics.renderPrometheus() };
}

test.each(scenarios)(
  "symptom: a broken supplier cost formula left an answer (stream=$stream, output=$output) unbilled",
  async ({ stream, output }) => {
    const { status, body, charges, metrics } = await ask("SUPPLIER", stream, output);
    expect(status).toBe(200);
    expect(body).toContain("Hello");
    expect(body).not.toContain("SETTLEMENT_ERROR");
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({
      status: "SETTLED",
      customerCostAtoms: 20_000n + BigInt(output) * 4_000n,
      supplierCostUsdAtoms: 0n,
      pricingSnapshot: { rc: "CUSTOMER", sc: "SUPPLIER", sc_error: "invalid_formula" },
    });
    expect(metrics).toContain('stg_gateway_unpriced_charges_total{side="supplier"} 1');
    expect(metrics).toContain('stg_gateway_unpriced_charges_total{side="customer"} 0');
  },
);

test.each(scenarios)(
  "symptom: a broken customer price formula left no record of an answer (stream=$stream, output=$output)",
  async ({ stream, output }) => {
    const { status, body, charges, metrics } = await ask("CUSTOMER", stream, output);
    expect(status).toBe(200);
    expect(body).toContain("Hello");
    expect(body).not.toContain("SETTLEMENT_ERROR");
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({
      status: "SETTLED",
      inputTokens: 10n,
      outputTokens: BigInt(output),
      customerCostAtoms: 0n,
      supplierCostUsdAtoms: 20_000n + BigInt(output) * 4_000n,
      pricingSnapshot: { rc: "CUSTOMER", sc: "SUPPLIER", rc_error: "invalid_formula" },
    });
    expect(metrics).toContain('stg_gateway_unpriced_charges_total{side="customer"} 1');
  },
);
