import { cacheEvidence, expectedCacheTokens } from "../inference/cache-expectation.ts";
import { afterAll, describe, expect, test } from "bun:test";
import type { Operation } from "@gateway/ai/values";
import type { SettlementItem } from "@gateway/billing";
import { compileRatingPlan, DEFAULT_CURRENCY_DECIMALS, type RateCard } from "@gateway/kernel";
import { createRandom, forEachSeed, type Random } from "../../../../tests/support/random.ts";
import { quoteReservationAtoms, resolveCustomerPricingSnapshot } from "../pricing.ts";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

let reply: () => Response = () => new Response(null, { status: 500 });
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => reply() });
afterAll(() => upstream.stop(true));

type Call = {
  operation: Operation;
  path: string;
  body: Record<string, unknown>;
  reply: Record<string, unknown>;
  card: Partial<RateCard>;
  multipart?: boolean;
};

async function run(call: Call) {
  const items: SettlementItem[] = [];
  const holds: bigint[] = [];
  const fixture = makeGatewayUnitFixture({
    upstreamBaseUrl: `http://127.0.0.1:${upstream.port}`,
    operationCap: ["chat", "images", "transcription", "embeddings", "videos"],
    customerCard: call.card,
    batcher: {
      submit: async (item) => {
        items.push(item);
        await fixture.quotaGuard.releaseHold(item.organizationId, item.requestId);
        return {
          requestId: item.requestId,
          chargeId: null,
          organizationId: item.organizationId,
          status: "COMMITTED",
          subDeductedAtoms: 0n,
          grantDeductedAtoms: 0n,
          cashDeductedAtoms: item.customerCostAtoms,
        };
      },
      databaseReady: async () => true,
      checkpoint: async () => true,
      drain: async () => undefined,
    },
  });
  const reserve = fixture.quotaGuard.reserve.bind(fixture.quotaGuard);
  fixture.quotaGuard.reserve = (request) => {
    holds.push(request.maxEstAtoms);
    return reserve(request);
  };
  reply = () => Response.json(call.reply);
  const fields = { model: "gpt-4o", ...call.body };
  let body: string | FormData = JSON.stringify(fields);
  if (call.multipart) {
    body = new FormData();
    body.set("file", new File([new Uint8Array(8)], "a.wav"));
    for (const [name, value] of Object.entries(fields)) body.set(name, String(value));
  }
  try {
    const response = await proxyInferenceRequest({
      deps: fixture.deps,
      operation: call.operation,
      request: new Request(`http://gateway.test${call.path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TEST_RAW_KEY}`,
          ...(call.multipart ? {} : { "content-type": "application/json" }),
        },
        body,
      }),
    });
    const text = await response.text();
    return { status: response.status, text, held: holds.at(-1), charged: items[0] };
  } finally {
    fixture.close();
  }
}

const rate = (atoms: number) => ({ numerator: String(atoms), denominator: "1" });
const formula = (
  expr: string,
  custom_extractors?: NonNullable<RateCard["formula"]>["custom_extractors"],
): Partial<RateCard> => ({
  rates: {},
  formula: {
    version: 1,
    mode: "expression",
    expr,
    ...(custom_extractors ? { custom_extractors } : {}),
  },
});
const images = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ b64_json: btoa(`image ${index}`) }));

function randomCall(random: Random): Call {
  const operation = random.pick(["images", "transcription", "embeddings", "chat"] as const);
  const cheaper = random.int(1, 9) / 10;
  const threshold = random.int(1, 9);
  const tokens = `input_tokens * ${random.int(1, 9)} / 1000000 + output_tokens * ${random.int(1, 90)} / 1000000`;
  const requested = random.int(1, 10);
  const card = random.pick<Partial<RateCard>>([
    { rates: { output_tokens: rate(random.int(1, 90_000)) } },
    {
      rates: {
        input_tokens: rate(random.int(1, 9_000)),
        output_tokens: rate(random.int(1, 90_000)),
      },
    },
    formula(tokens),
    formula(`req.est_input_tokens * 0.001 + ${tokens}`),
    formula(`req.output_bound / 1000 + ${tokens}`),
    ...(operation === "images"
      ? [
          { rates: { images: rate(random.int(1, 90_000)) } },
          formula(`if(images < ${threshold}, images * 1, images * ${cheaper})`),
          formula(`if(images == ${requested}, 0.01, 5)`),
        ]
      : []),
  ]);
  const inputTokens = random.int(1, 4);
  const outputTokens = random.int(1, 4_096);
  if (operation === "images") {
    const delivered = random.int(1, requested);
    return {
      operation,
      path: "/v1/images/generations",
      card,
      body: { prompt: "a word or two ".repeat(random.int(1, 40)), n: requested },
      reply: {
        created: 1,
        data: images(delivered),
        ...(random.chance(0.7)
          ? {
              usage: {
                input_tokens: inputTokens,
                output_tokens: outputTokens * delivered,
                total_tokens: inputTokens + outputTokens * delivered,
              },
            }
          : {}),
      },
    };
  }
  if (operation === "transcription")
    return {
      operation,
      path: "/v1/audio/transcriptions",
      card,
      multipart: true,
      body: {},
      reply: {
        text: "hi",
        usage: {
          type: "tokens",
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
        },
      },
    };
  if (operation === "embeddings")
    return {
      operation,
      path: "/v1/embeddings",
      card,
      body: { input: "several words to embed" },
      reply: {
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0] }],
        usage: { prompt_tokens: inputTokens, total_tokens: inputTokens },
      },
    };
  const limit = random.int(1, 4_096);
  const candidates = random.int(1, 4);
  const completion = random.int(1, limit * candidates);
  return {
    operation,
    path: "/v1/chat/completions",
    card,
    body: {
      messages: [{ role: "user", content: "several words to answer" }],
      max_completion_tokens: limit,
      n: candidates,
    },
    reply: {
      id: "c",
      object: "chat.completion",
      model: "gpt-4o",
      choices: Array.from({ length: candidates }, (_, index) => ({
        index,
        message: { role: "assistant", content: "ok" },
        finish_reason: "stop",
      })),
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: completion,
        total_tokens: inputTokens + completion,
      },
    },
  };
}

describe("reservation covers settlement", () => {
  test("a charge within the declared request limits never exceeds the amount held", async () => {
    let settled = 0;
    await forEachSeed(300, async (random) => {
      const call = randomCall(random);
      const { status, text, held, charged } = await run(call);
      const shown = JSON.stringify({ call: { ...call, reply: undefined }, status });
      if (status === 402) return;
      expect(`${status} ${status === 200 ? "" : text} ${shown}`).toStartWith("200 ");
      if (held === undefined || charged === undefined || held < charged.customerCostAtoms)
        throw new Error(`Held ${held}, charged ${charged?.customerCostAtoms}: ${shown}`);
      settled++;
    });
    expect(settled).toBeGreaterThan(200);
  });

  test("an estimated input price is held for an operation without a token limit", async () => {
    const result = await run({
      operation: "images",
      path: "/v1/images/generations",
      card: formula("req.est_input_tokens * 0.001"),
      body: { prompt: "x ".repeat(200) },
      reply: { created: 1, data: images(1) },
    });
    expect(result.status).toBe(200);
    expect(result.held).toBeGreaterThan(0n);
    expect(result.charged?.customerCostAtoms).toBe(result.held!);
  });

  test("two prices that name the same custom metric each read their own request field", () => {
    const priced = ["size", "scale"].map((path) => ({
      id: `card-${path}`,
      side: "CUSTOMER" as const,
      currency: "USD",
      basis: "PROVIDER_USAGE" as const,
      model: path,
      operation: "*" as const,
      ceilings: {},
      ...formula("custom.amount * 1", [
        { name: "amount", source: "request", path, default_value: "0", ceiling: "10" },
      ]),
      rates: {},
    }));
    const plan = compileRatingPlan({
      rateCards: priced,
      currencyDecimals: DEFAULT_CURRENCY_DECIMALS,
    });
    const quotes = priced.map(({ model }) =>
      quoteReservationAtoms(
        resolveCustomerPricingSnapshot({
          plan,
          modelPublicId: model,
          operation: "images",
          currency: "USD",
          ratedAtIso: "2026-01-01T00:00:00.000Z",
          organizationId: "org",
        })!,
        { requestBody: { size: 2, scale: 5 } },
        0,
      ),
    );
    expect(quotes[1]! * 2n).toBe(quotes[0]! * 5n);
    expect(quotes[0]).toBeGreaterThan(0n);
  });

  test("embeddings do not hold money for output they cannot produce", async () => {
    const result = await run({
      operation: "embeddings",
      path: "/v1/embeddings",
      card: { rates: { output_tokens: rate(1_000_000) } },
      body: { input: "one" },
      reply: {
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0] }],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      },
    });
    expect(result).toMatchObject({ status: 200, held: 0n });
  });

  test("property: tiny positive video durations within 18 decimal places reserve and charge one atom", async () => {
    for (const seconds of [1e-13, "0.0000000000001", 1e-18, "0.000000000000000001"]) {
      const result = await run({
        operation: "videos",
        path: "/v1/videos",
        card: formula("video_seconds * 0.1"),
        body: { prompt: "x", seconds },
        reply: { status: "completed", seconds },
      });
      expect({
        seconds,
        status: result.status,
        held: result.held,
        charged: result.charged?.customerCostAtoms,
      }).toEqual({ seconds, status: 200, held: 1n, charged: 1n });
    }
  });

  test("a video duration outside the exact decimal range is refused as an invalid request", async () => {
    const seconds = [1e21, -1, 0, 1e-19, "0.0000000000000000001", "0"];
    for (const value of seconds) {
      const result = await run({
        operation: "videos",
        path: "/v1/videos",
        card: formula("video_seconds * 0.1"),
        body: { prompt: "x", seconds: value },
        reply: { id: "v", status: "queued" },
      });
      expect({ value, status: result.status, held: result.held }).toEqual({
        value,
        status: 400,
        held: undefined,
      });
    }
  });

  test("the generator reaches every operation", () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 300; seed++) seen.add(randomCall(createRandom(seed)).operation);
    expect([...seen].sort()).toEqual(["chat", "embeddings", "images", "transcription"]);
  });
});

test("property: a redundant cache write total cannot shorten the one-hour hit window", () => {
  for (const total of [1, 10, 100000]) {
    for (const short of [0, 1, total]) {
      const long = total - short;
      const split = { cache_write_5m_tokens: String(short), cache_write_1h_tokens: String(long) };
      const aggregate = { cache_write_tokens: String(total) };
      for (const usage of [
        split,
        { ...aggregate, ...split },
        { ...aggregate, cache_write_1h_tokens: String(long) },
        { ...aggregate, cache_write_5m_tokens: String(short) },
      ]) {
        const evidence = {
          input: total,
          output: 1,
          channelId: "c",
          channelKeyId: "k",
          endedAtMs: 1000,
          ...cacheEvidence(usage, true),
        };
        const expires = 1000 + (short === 0 ? 59 : 4) * 60000;
        const predicted = (nowMs: number) =>
          expectedCacheTokens(evidence, { nowMs, cacheMarked: true, channelKeyId: "k" });
        expect(predicted(expires)).toBe(total);
        expect(predicted(expires + 1)).toBe(0);
      }
    }
  }
});
