import { afterEach, expect, test } from "bun:test";
import { releaseGateways, serveGateway } from "./upstream-fixture.ts";

afterEach(releaseGateways);

const messages = [{ role: "user", content: "hi" }];
const chatAnswer = (usage: object) =>
  Response.json({
    id: "c",
    object: "chat.completion",
    model: "gpt-4o",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, ...usage },
  });
const rate = (numerator: string) => ({ numerator, denominator: "1" });

test.each([2n ** 53n, 2n ** 63n, 10n ** 37n])(
  "property: oversized embedding cache writes %s cannot overflow settlement or discard the vector",
  async (writes) => {
    let total = 7n;
    let long: bigint | undefined;
    const gateway = serveGateway(
      () =>
        Response.json({
          object: "list",
          model: "gpt-4o",
          data: [{ object: "embedding", embedding: [0.125], index: 0 }],
          usage: {
            prompt_tokens: String(total + 2n),
            total_tokens: String(total + 2n),
            prompt_tokens_details: {
              cache_write_tokens: String(total),
              cache_write_tokens_details: { ttl_12h_tokens: long?.toString() },
            },
          },
        }),
      { operationCap: ["embeddings"] },
    );
    for (const amount of [7n, writes]) {
      total = amount;
      for (long of [undefined, 0n, 3n, total]) {
        const response = await gateway.send("embeddings", "/v1/embeddings", { input: "hi" });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ data: [{ embedding: [0.125] }] });
        const item = gateway.settled.at(-1)!;
        expect(item).toMatchObject({
          customerCostAtoms: total === 7n ? 18_000n : 0n,
          cacheWrite5mTokens: total === 7n ? total - (long ?? 0n) : 0n,
          cacheWrite1hTokens: 0n,
          cacheWrite12hTokens: total === 7n ? (long ?? 0n) : 0n,
        });
        if (total === writes)
          expect(item.pricingSnapshot).toMatchObject({
            rc_error: "cost_out_of_range",
            sc_error: "cost_out_of_range",
            usage: { cache_write_tokens: String(writes) },
          });
      }
    }
    expect(gateway.settled).toHaveLength(8);
  },
);

test.each([
  ["has no customer price", { model: "another-model" }],
  ["is only priced for another operation", { operation: "embeddings" as const }],
  ["is only priced in another currency", { currency: "POINTS" as const }],
])("symptom: a model that %s was served for free", async (_name, customerCard) => {
  const gateway = serveGateway(() => chatAnswer({}), { customerCard });
  const response = await gateway.send("chat", "/v1/chat/completions", { messages });
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ error: { code: "model_not_priced" } });
  expect(gateway.bodies).toEqual([]);
  expect(gateway.settled).toEqual([]);
  expect((await gateway.holds()) ?? 0).toBe(0);
});

test("a model deliberately priced at zero is served without charge", async () => {
  const gateway = serveGateway(() => chatAnswer({}), {
    customerCard: { rates: { input_tokens: rate("0"), output_tokens: rate("0") } },
  });
  const response = await gateway.send("chat", "/v1/chat/completions", { messages });
  expect(response.status).toBe(200);
  expect(gateway.settled.map((item) => item.customerCostAtoms)).toEqual([0n]);
});

test.each([0, 1, 900, 999, 1000])(
  "symptom: %i cached prompt tokens were free when the card has no cache price",
  async (cached) => {
    const gateway = serveGateway(
      () => chatAnswer({ prompt_tokens_details: { cached_tokens: cached } }),
      {},
    );
    const response = await gateway.send("chat", "/v1/chat/completions", { messages });
    expect(response.status).toBe(200);
    expect(gateway.settled).toMatchObject([
      {
        inputTokens: BigInt(1000 - cached),
        cacheReadTokens: BigInt(cached),
        customerCostAtoms: 2_400_000n,
        supplierCostUsdAtoms: 1_200_000n,
      },
    ]);
  },
);

test.each([0, 1, 700, 799, 800])(
  "symptom: %i Anthropic cache writes were free when the card has no write price",
  async (writes) => {
    const gateway = serveGateway(
      () =>
        Response.json({
          id: "m",
          type: "message",
          role: "assistant",
          model: "gpt-4o",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: {
            input_tokens: 800 - writes,
            cache_creation_input_tokens: writes,
            cache_read_input_tokens: 200,
            output_tokens: 100,
          },
        }),
      { preset: "anthropic" },
    );
    const response = await gateway.send("messages", "/v1/messages", { messages, max_tokens: 200 });
    expect(response.status).toBe(200);
    expect(gateway.settled).toMatchObject([
      {
        inputTokens: BigInt(800 - writes),
        cacheReadTokens: 200n,
        cacheWrite5mTokens: BigInt(writes),
        customerCostAtoms: 2_400_000n,
        supplierCostUsdAtoms: 1_200_000n,
      },
    ]);
  },
);

for (const media_pricing of ["partitioned", "surcharge"] as const)
  for (const side of ["input", "output"] as const)
    test.each([1, 1_000_000, 1_000_000_000])(
      `rejected ${side} totals cannot leave billable ${media_pricing} audio details at limit + %i`,
      async (extra) => {
        const tokens = (side === "input" ? 128_000 : 4_096) + extra;
        const prompt = side === "input" ? tokens : 10;
        const output = side === "output" ? tokens : 5;
        const detail = side === "output" ? "completion_tokens_details" : "prompt_tokens_details";
        const gateway = serveGateway(
          () =>
            chatAnswer({
              prompt_tokens: prompt,
              completion_tokens: output,
              total_tokens: prompt + output,
              [detail]: { audio_tokens: tokens },
            }),
          {
            customerCard: {
              media_pricing,
              rates: {
                input_tokens: rate("2000"),
                output_tokens: rate("4000"),
                audio_input_tokens: rate("10000"),
                audio_output_tokens: rate("20000"),
              },
              ceilings: { audio_input_tokens: "128000", audio_output_tokens: "4096" },
            },
          },
        );
        const response = await gateway.send("chat", "/v1/chat/completions", {
          messages,
          max_tokens: 1_000,
        });
        expect(response.status, await response.text()).toBe(200);
        expect(gateway.settled).toHaveLength(1);
        const item = gateway.settled[0]!;
        expect(item.customerCostAtoms).toBe(side === "input" ? 36_000n : 24_000n);
        expect(item.supplierCostUsdAtoms).toBe(side === "input" ? 18_000n : 12_000n);
        expect(item.customerCostAtoms).toBe(2n * item.supplierCostUsdAtoms!);
        expect(item.pricingSnapshot).toMatchObject({
          reported_usage: { [`audio_${side}_tokens`]: String(tokens) },
        });
      },
    );

test("property: formulas referencing both total and duration cannot lose an implied cache quantity", async () => {
  for (const detail of [
    { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 3 },
    { ephemeral_5m_input_tokens: 1 },
    { ephemeral_1h_input_tokens: 3 },
  ]) {
    const gateway = serveGateway(
      () =>
        Response.json({
          id: "m",
          type: "message",
          role: "assistant",
          model: "gpt-4o",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: {
            input_tokens: 2,
            output_tokens: 1,
            cache_creation_input_tokens: 4,
            cache_creation: detail,
          },
        }),
      {
        preset: "anthropic",
        customerCard: {
          rates: {},
          formula: {
            version: 1,
            mode: "expression",
            expr: "(input_tokens * if(input_tokens + cache_write_tokens >= 10, 4, 2) + cache_write_5m_tokens * 3 + cache_write_1h_tokens * 5) / 1e6",
          },
        },
      },
    );
    const result = await gateway.send("messages", "/v1/messages", { messages, max_tokens: 10 });
    expect(result.status, await result.text()).toBe(200);
    expect(gateway.settled).toMatchObject([{ customerCostAtoms: 22_000n }]);
  }
});

function responseWithMetrics(stream: boolean, usage: string, trailers: string[] = []) {
  if (!stream)
    return new Response(
      `{"id":"c","object":"chat.completion","model":"gpt-4o","choices":[{"index":0,"message":{"role":"assistant","content":"answer"},"finish_reason":"stop"}],"usage":${usage}}`,
      { headers: { "content-type": "application/json" } },
    );
  return new Response(
    [
      'data: {"id":"c","choices":[{"index":0,"delta":{"content":"answer"}}]}',
      'data: {"id":"c","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      `data: {"id":"c","choices":[],"usage":${usage}}`,
      ...trailers,
      "data: [DONE]",
      'data: {"error":null,"usage":{"compute_seconds":9}}',
      "",
    ].join("\n\n"),
    { headers: { "content-type": "text/event-stream" } },
  );
}

for (const stream of [false, true])
  test.each([
    ["12", 120_000_000n],
    ["0", 0n],
    ["1e-13", 1n],
    ["1.000000000000000001", 10_000_001n],
    [undefined, 30_000_000n],
  ] as const)(
    `property: a response custom metric %s survives frame boundaries and exact rounding (stream=${stream})`,
    async (literal, atoms) => {
      const raw = literal === undefined ? "" : ',"compute_seconds":' + literal;
      const usage = '{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15' + raw + "}";
      const gateway = serveGateway(
        () =>
          responseWithMetrics(stream, usage, [
            'data: {"id":"c","choices":[],"usage":{"total_tokens":15}}',
            'data: {"error":{"code":500,"message":"failed"},"usage":{"compute_seconds":10}}',
            'data: {"vendor_code":"rejected","choices":[],"usage":{"compute_seconds":8}}',
          ]),
        {
          preset: "openai",
          errorRules: [{ path: "vendor_code", equals: "rejected", retry_kind: "client_error" }],
          customerCard: {
            rates: {},
            formula: {
              version: 1,
              mode: "expression",
              expr: "custom.compute_sec * 0.01",
              custom_extractors: [
                {
                  name: "compute_sec",
                  source: "response",
                  path: "usage.compute_seconds",
                  default_value: "3",
                  ceiling: "600",
                },
              ],
            },
          },
        },
      );
      const result = await gateway.send("chat", "/v1/chat/completions", { messages, stream });
      const text = await result.text();
      expect(result.status, text).toBe(200);
      expect(text).toContain("answer");
      if (stream) expect(text).toContain("[DONE]");
      expect(gateway.bodies).toHaveLength(1);
      expect(gateway.settled).toMatchObject([
        { customerCostAtoms: atoms, supplierCostAtoms: 20_000n },
      ]);
    },
  );

test.each([0, 1, 20, 30])(
  "replaying the cache total after %i long writes cannot change the final rate",
  async (long) => {
    const gateway = serveGateway(
      () => {
        const total = { cache_write_tokens: 30 };
        const items = [
          { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
          {
            choices: [],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
              prompt_tokens_details: {
                ...total,
                cache_write_tokens_details: { ttl_12h_tokens: long },
              },
            },
          },
          { choices: [], usage: { prompt_tokens_details: total } },
        ];
        return new Response(
          items.map((item) => "data: " + JSON.stringify(item) + "\n\n").join("") +
            "data: [DONE]\n\n",
          {
            headers: { "content-type": "text/event-stream" },
          },
        );
      },
      {
        preset: "openai",
        customerCard: {
          rates: {
            input_tokens: rate("2000"),
            output_tokens: rate("4000"),
            cache_write_tokens: rate("2000"),
            cache_write_12h_tokens: rate("5000"),
          },
        },
      },
    );
    const result = await gateway.send("chat", "/v1/chat/completions", { messages, stream: true });
    const text = await result.text();
    expect(result.status, text).toBe(200);
    expect(text).toContain("[DONE]");
    expect(gateway.settled).toMatchObject([
      {
        inputTokens: 70n,
        cacheWrite5mTokens: BigInt(30 - long),
        cacheWrite12hTokens: BigInt(long),
        customerCostAtoms: 240_000n + 3_000n * BigInt(long),
        supplierCostUsdAtoms: 120_000n,
      },
    ]);
  },
);

for (const stream of [false, true])
  test.each([
    ["6", "8", 60_000_000n, 80_000_000n],
    ["6.000000000000000001", "8", 0n, 80_000_000n],
    ["1200", "8", 0n, 80_000_000n],
    ["6", "8.000000000000000001", 60_000_000n, 0n],
  ] as const)(
    `response units %s/%s must preserve delivery and charge only cards within their ceiling (stream=${stream})`,
    async (customer, supplier, customerCostAtoms, supplierCostAtoms) => {
      const formula = (path: string, ceiling: string) => ({
        version: 1 as const,
        mode: "expression" as const,
        expr: "custom.units * 0.01",
        custom_extractors: [{ name: "units", source: "response" as const, path, ceiling }],
      });
      const usage = `{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"customer":${customer},"supplier":${supplier}}`;
      const gateway = serveGateway(() => responseWithMetrics(stream, usage), {
        customerCard: { rates: {}, formula: formula("usage.customer", "6") },
        customerModifiers: [
          {
            id: "supplier-formula",
            layer: "PRODUCT",
            kind: "EXACT_RATE_CARD",
            priority: 10,
            enabled: true,
            stacking: "EXCLUSIVE",
            match: { side: "SUPPLIER" },
            rate_card: {
              id: "supplier-price",
              side: "SUPPLIER",
              currency: "USD",
              basis: "PROVIDER_USAGE",
              rates: {},
              ceilings: {},
              formula: formula("usage.supplier", "8"),
            },
          },
        ],
      });
      const result = await gateway.send("chat", "/v1/chat/completions", { messages, stream });
      const text = await result.text();
      expect(result.status, text).toBe(200);
      expect(text).toContain("answer");
      if (stream) expect(text).toContain("[DONE]");
      expect(gateway.bodies).toHaveLength(1);
      expect(gateway.settled).toHaveLength(1);
      const item = gateway.settled[0]!;
      expect(item).toMatchObject({ customerCostAtoms, supplierCostAtoms });
      expect(item.pricingSnapshot?.rc_error).toBe(
        customerCostAtoms ? undefined : "billing_ceiling",
      );
      expect(item.pricingSnapshot?.sc_error).toBe(
        supplierCostAtoms ? undefined : "billing_ceiling",
      );
      if (!customerCostAtoms || !supplierCostAtoms) {
        expect(item.pricingSnapshot).toMatchObject({
          customer_metrics: { units: customer },
          supplier_metrics: { units: supplier },
          usage: { input_tokens: "10", output_tokens: "5" },
        });
      }
      expect(await gateway.holds()).toBe(0);
    },
  );
