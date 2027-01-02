import { expect, test } from "bun:test";
import { Lifecycle } from "@gateway/runtime";
import { streamAnswer } from "../../../../tests/support/protocol-answers.ts";
import { createRandom, forEachSeed } from "../../../../tests/support/random.ts";
import { createGatewayMetrics } from "../metrics.ts";
import { proxyInferenceRequest } from "../proxy.ts";
import type { GatewayDeps } from "../inference/types.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

function createStreamGateway(
  fast: boolean,
  slots: number,
  acknowledge: (receipt: () => void) => void,
) {
  const fx = makeGatewayUnitFixture({
    upstreamBaseUrl: "https://upstream.example/v1",
    maxBodyBytes: 4096,
    maxInFlightBodyBytes: 8192,
  });
  const body = streamAnswer(createRandom(1), "chat", {
    segments: [{ kind: "text", text: "Hello world" }],
    tokens: { input: 10, output: 5, cached: 0, reasoning: 0 },
    finish: "stop",
  });
  const contentType = "text/event-stream";
  const headers = { "content-type": contentType };
  const wallet = Promise.withResolvers<void>();
  const tracked: Promise<void>[] = [];
  const deps: GatewayDeps = {
    ...fx.deps,
    lifecycle: new Lifecycle(slots),
    transport: {
      ...fx.deps.transport,
      tryPrepareDispatchSync: () => null,
      async fetchFast() {
        if (fast) return { fast: true, status: 200, contentType, headers, body };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const middle = Math.floor(body.length / 2);
            controller.enqueue(body.subarray(0, middle));
            controller.enqueue(body.subarray(middle));
            controller.close();
          },
        });
        return { fast: false, response: new Response(stream, { headers }) };
      },
    },
    trackPendingSettlement: (work) => void tracked.push(work),
    settlementBatcher: {
      ...fx.deps.settlementBatcher,
      acceptsAsyncDelivery: () => false,
      async submit(item, onDurable) {
        if (onDurable) acknowledge(onDurable);
        await wallet.promise;
        return fx.deps.settlementBatcher.submit(item);
      },
    },
  };
  return {
    lifecycle: deps.lifecycle,
    metrics: deps.metrics,
    holds: async () =>
      (await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount,
    ask: (content = "hi") =>
      proxyInferenceRequest({
        deps,
        operation: "chat",
        request: new Request("http://gw.local/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: fx.model.publicId,
            messages: [{ role: "user", content }],
            stream: true,
          }),
        }),
      }),
    async close() {
      wallet.resolve();
      try {
        await Promise.all(tracked);
      } finally {
        fx.close();
      }
    },
  };
}

test.each([1, 3])(
  "property: durable streams release their terminal before a stalled wallet without freeing overloaded admission slots (%i streams)",
  async (count) => {
    const waiting = Promise.withResolvers<void>();
    const receipts: Array<() => void> = [];
    const gateway = createStreamGateway(false, count, (receipt) => {
      receipts.push(receipt);
      if (receipts.length === count) waiting.resolve();
    });
    let ended = 0;
    const answers = Array.from({ length: count }, async () => {
      const response = await gateway.ask();
      const text = await response.text();
      ended++;
      return text;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await waiting.promise;
      expect(ended).toBe(0);
      for (const receipt of receipts.toReversed()) receipt();
      const timeout = new Promise<string[]>((resolve) => {
        timer = setTimeout(() => resolve([]), 400);
      });
      const result = await Promise.race([Promise.all(answers), timeout]);
      expect(result).toHaveLength(count);
      for (const text of result) expect(text).toContain("data: [DONE]");
      expect(gateway.lifecycle.size).toBe(count);
      await expect(gateway.ask()).rejects.toMatchObject({ code: "overloaded" });
      expect(await gateway.holds()).toBe(count);
    } finally {
      clearTimeout(timer);
      await gateway.close();
      await Promise.all(answers);
    }
    expect(gateway.lifecycle.size).toBe(0);
    expect(await gateway.holds()).toBe(0);
  },
);

test("symptom: completed buffered streams exhausted upload capacity while waiting for wallet settlement", async () => {
  const gateway = createStreamGateway(true, 3, (receipt) => receipt());
  try {
    for (let i = 0; i < 3; i++) {
      const response = await gateway.ask("a".repeat(3400));
      const text = await response.text();
      expect(response.status, text).toBe(200);
      expect(text).toContain("data: [DONE]");
    }
    await expect(gateway.ask()).rejects.toMatchObject({ code: "overloaded" });
  } finally {
    await gateway.close();
  }
  expect(gateway.lifecycle.size).toBe(0);
  expect(await gateway.holds()).toBe(0);
});

test.each([false, true])(
  "symptom: a multi-event stream omitted first output or finalization from its phase metrics (buffered=%p)",
  async (fast) => {
    const gateway = createStreamGateway(fast, 1, (receipt) => receipt());
    try {
      const response = await gateway.ask();
      expect(await response.text()).toContain("data: [DONE]");
      const metrics = gateway.metrics
        .renderPrometheus()
        .split("\n")
        .filter((line) => line.includes("_ms_count "));
      for (const phase of [
        "authentication",
        "decode_route",
        "admission",
        "first_output",
        "settlement_receipt",
        "stream_finalize",
      ]) {
        expect(metrics).toContain("stg_gateway_" + phase + "_ms_count 1");
      }
    } finally {
      await gateway.close();
    }
  },
);

test("property: phase buckets are cumulative at exact boundaries and preserve the overflow sample", async () => {
  await forEachSeed(32, (random) => {
    const metrics = createGatewayMetrics();
    const samples = [
      0,
      0.25,
      1,
      5,
      50,
      60000,
      60001,
      ...Array.from({ length: 25 }, () => random.int(0, 8000) / 100),
    ];
    for (const ms of samples) metrics.recordPhase("first_output", ms);
    const lines = metrics.renderPrometheus().split("\n");
    const fields = lines.filter((line) => line.startsWith("stg_gateway_first_output_ms_bucket"));
    expect(fields.length).toBeGreaterThan(2);
    for (const field of fields) {
      const [, limit, count] = field.match(/le="(.*?)"} (\d+)$/)!;
      expect(Number(count)).toBe(
        samples.filter((ms) => limit === "+Inf" || ms <= Number(limit)).length,
      );
    }
    expect(lines).toContain("stg_gateway_first_output_ms_count " + samples.length);
    expect(lines).toContain('stg_gateway_first_output_ms_bucket{le="+Inf"} ' + samples.length);
  });
});
