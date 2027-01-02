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
  (["SUPPLIER", "CUSTOMER", "BOTH"] as const).flatMap((side) =>
    [1, 10, 50, 101].map((input) => ({ stream, side, input })),
  ),
);
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function answer(isStream: boolean, input: number, output: number): Response {
  const usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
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

async function ask(
  { side: formulaSide, stream: isStream, input }: (typeof scenarios)[number],
  output: number,
) {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return answer(isStream, input, output);
    },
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
        rates: side === formulaSide || formulaSide === "BOTH" ? {} : RATES,
        ...(side === formulaSide || formulaSide === "BOTH"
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
  return {
    requests,
    status: response.status,
    body,
    charges,
    holds: (await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount,
    metrics: fx.deps.metrics.renderPrometheus(),
  };
}

test.each(scenarios)(
  "property: a zero or negative $side formula cannot lose an answer or change the other side (stream=$stream, input=$input)",
  async (scenario) => {
    const { input, stream, side } = scenario;
    const outputs = new Set([Math.max(1, input - 1), input, input + 1, 50, 101]);
    for (const output of outputs) {
      const { requests, status, body, charges, holds, metrics } = await ask(scenario, output);
      const label = `output=${output}`;
      expect(status, body).toBe(200);
      expect(requests, label).toBe(1);
      expect(body.match(/Hello/g), label).toEqual(["Hello"]);
      expect(body.match(/\[DONE\]/g)?.length ?? 0, label).toBe(stream ? 1 : 0);
      expect(body, label).not.toContain("SETTLEMENT_ERROR");
      expect(charges, label).toHaveLength(1);
      expect(holds, label).toBe(0);
      const linear = BigInt(input * 2_000 + output * 4_000);
      const formula = BigInt(Math.max(0, input - output)) * 1_000_000n;
      const customerFailed = side !== "SUPPLIER" && output > input;
      const supplierFailed = side !== "CUSTOMER" && output > input;
      expect(charges[0], label).toMatchObject({
        status: "SETTLED",
        inputTokens: BigInt(input),
        outputTokens: BigInt(output),
        customerCostAtoms: side === "SUPPLIER" ? linear : formula,
        supplierCostUsdAtoms: side === "CUSTOMER" ? linear : formula,
        pricingSnapshot: { rc: "CUSTOMER", sc: "SUPPLIER" },
      });
      const snapshot = charges[0]!.pricingSnapshot!;
      expect(snapshot.rc_error, label).toBe(customerFailed ? "invalid_formula" : undefined);
      expect(snapshot.sc_error, label).toBe(supplierFailed ? "invalid_formula" : undefined);
      expect(metrics, label).toContain(
        `stg_gateway_unpriced_charges_total{side="customer"} ${Number(customerFailed)}`,
      );
      expect(metrics, label).toContain(
        `stg_gateway_unpriced_charges_total{side="supplier"} ${Number(supplierFailed)}`,
      );
    }
  },
);
