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

test("symptom: cached prompt tokens were free when the card has no cache price", async () => {
  const gateway = serveGateway(
    () => chatAnswer({ prompt_tokens_details: { cached_tokens: 900 } }),
    {},
  );
  const response = await gateway.send("chat", "/v1/chat/completions", { messages });
  expect(response.status).toBe(200);
  expect(gateway.settled).toMatchObject([
    {
      inputTokens: 100n,
      cacheReadTokens: 900n,
      customerCostAtoms: 2_400_000n,
      supplierCostUsdAtoms: 1_200_000n,
    },
  ]);
});

test("symptom: Anthropic cache writes were free when the card has no write price", async () => {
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
          input_tokens: 100,
          cache_creation_input_tokens: 700,
          cache_read_input_tokens: 200,
          output_tokens: 100,
        },
      }),
    { preset: "anthropic" },
  );
  const response = await gateway.send("messages", "/v1/messages", { messages, max_tokens: 200 });
  expect(response.status).toBe(200);
  expect(gateway.settled.map((item) => item.customerCostAtoms)).toEqual([2_400_000n]);
});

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
