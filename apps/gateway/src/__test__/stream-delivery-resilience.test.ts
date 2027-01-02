import { afterEach, describe, expect, test } from "bun:test";
import type { SettlementItem } from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import type { RequestFailure } from "../error-response.ts";
import { createStreamCheckpoints } from "../inference/attempt/response/stream-checkpoint.ts";
import { BILLING_UNAVAILABLE, HOLD_EXHAUSTED } from "../inference/failures.ts";
import { proxyInferenceRequest } from "../proxy.ts";
import type { InferenceRequestLogEntry } from "../request-log-writer.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes?: Uint8Array) => new TextDecoder().decode(bytes);
const DONE = encode("data: [DONE]\n\n");

const chunk = (content: string, outputTokens: number, finish: string | null = null, input = 10) =>
  encode(
    `data: ${JSON.stringify({
      id: "cmpl-resilience",
      object: "chat.completion.chunk",
      created: 1,
      model: "gpt-4o",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: finish }],
      usage: {
        prompt_tokens: input,
        completion_tokens: outputTokens,
        total_tokens: input + outputTokens,
      },
    })}\n\n`,
  );

const until = async (ready: () => boolean) => {
  for (let i = 0; i < 400 && !ready(); i++) await Bun.sleep(5);
  expect(ready()).toBe(true);
};

const readNext = async (reader: ReadableStreamDefaultReader<Uint8Array>) =>
  decode((await reader.read()).value);

const drainText = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
  const decoder = new TextDecoder();
  let text = "";
  for (let r = await reader.read(); !r.done; r = await reader.read())
    text += decoder.decode(r.value);
  return text;
};

function createControlledStream(
  first: Uint8Array,
  options: {
    stored?: (item: SettlementItem) => boolean | Promise<boolean>;
    renewMs?: number;
  } = {},
) {
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            upstream = controller;
            controller.enqueue(first);
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  const checkpoints: SettlementItem[] = [];
  const charges: SettlementItem[] = [];
  const logged: InferenceRequestLogEntry[] = [];
  const fx = makeGatewayUnitFixture({
    upstreamBaseUrl: `http://127.0.0.1:${server.port}/v1`,
  });
  Object.assign(fx.deps.config, { holdRenewIntervalMs: options.renewMs ?? 20 });
  cleanups.push(() => {
    fx.close();
    void server.stop(true);
  });
  const { submit } = fx.deps.settlementBatcher;
  const deps = {
    ...fx.deps,
    requestLogWriter: {
      ...fx.deps.requestLogWriter,
      mode: "errors_only" as const,
      enqueue: (entry: InferenceRequestLogEntry) => void logged.push(entry),
    },
    settlementBatcher: {
      ...fx.deps.settlementBatcher,
      submit: async (item: SettlementItem) => {
        charges.push(item);
        return submit(item);
      },
      checkpoint: async (item: SettlementItem) => {
        checkpoints.push(item);
        return options.stored ? options.stored(item) : true;
      },
    },
  };
  const ask = (fields: object = { stream: true }) =>
    proxyInferenceRequest({
      deps,
      operation: "chat",
      request: new Request("http://gw.local/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [{ role: "user", content: "hi" }],
          ...fields,
        }),
      }),
    });
  const organizationId = fx.apiKeyRecord.organizationId;
  const org = async () => (await fx.quotaGuard.inspectOrgState(organizationId))!;
  const keepAvailable = async (keepAtoms: bigint) => {
    const { availAtoms, reservedAtoms } = await org();
    const take = availAtoms - reservedAtoms - keepAtoms;
    if (take <= 0n) return 0n;
    const res = await fx.quotaGuard.reserve({
      organizationId,
      requestId: fastUuidV7(),
      maxEstAtoms: take,
    });
    expect(res.status).toBe("OK");
    return take;
  };
  return {
    ask,
    checkpoints,
    charges,
    logged,
    org,
    keepAvailable,
    deps,
    send: (bytes: Uint8Array) => upstream.enqueue(bytes),
    finish: (outputTokens: number, inputTokens = 10) => {
      upstream.enqueue(chunk("", outputTokens, "stop", inputTokens));
      upstream.enqueue(DONE);
      upstream.close();
    },
  };
}

describe("stream delivery resilience and deterministic acceptance rules", () => {
  test("symptom: inflated mid-stream output_tokens above requested max_tokens falsely cuts off a funded stream with insufficient_balance", async () => {
    const run = createControlledStream(chunk("Hello ", 2_000), { renewMs: 60_000 });
    await run.keepAvailable(250_000n);
    const response = await run.ask({ stream: true, max_tokens: 50 });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    try {
      expect(await readNext(reader)).toContain("Hello ");
      run.send(chunk("world!", 3_000));
      expect(await readNext(reader)).toContain("world!");
      run.finish(3_000);
      const tail = await drainText(reader);
      expect(tail).toContain("data: [DONE]");
      expect(tail).not.toContain("insufficient_balance");
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    expect(run.charges).toHaveLength(1);
    expect(run.charges[0]).toMatchObject({
      status: "SETTLED",
      inputTokens: 10n,
      outputTokens: 3n,
      customerCostAtoms: 32_000n,
      supplierCostUsdAtoms: 16_000n,
      pricingSnapshot: {
        usage_conflict: "output exceeds the requested limit and delivered estimate",
        reported_usage: { input_tokens: "10", output_tokens: "3000" },
      },
    });
    expect(run.charges[0]!.errorCode).toBeUndefined();
    expect(run.logged).toMatchObject([
      {
        http_status: 200,
        notices: [
          {
            code: "usage_conflict",
            detail: "output exceeds the requested limit and delivered estimate",
          },
        ],
      },
    ]);
    expect(run.deps.metrics.renderPrometheus()).toContain(
      'stg_gateway_usage_conflicts_total{channel_id="01960000-0000-7000-8000-000000000021"} 1',
    );
    expect((await run.org()).holdsCount).toBe(1);
  });

  test("genuine over-limit streamed output still triggers hold expansion and stops on insufficient_balance", async () => {
    const bodyText = "word ".repeat(80);
    const run = createControlledStream(chunk(bodyText, 100), { renewMs: 60_000 });
    await run.keepAvailable(100_000n);
    const response = await run.ask({ stream: true, max_tokens: 10 });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("insufficient_balance");
    expect(text).not.toContain("data: [DONE]");
    expect(run.charges).toHaveLength(1);
    expect(run.charges[0]).toMatchObject({
      status: "SETTLED",
      inputTokens: 10n,
      outputTokens: 100n,
      customerCostAtoms: 420_000n,
      errorCode: "insufficient_balance",
      pricingSnapshot: {
        usage_conflict: "output exceeds the requested limit",
      },
    });
    expect(run.charges[0]!.pricingSnapshot?.reported_usage).toBeUndefined();
  });

  test.each([1, 2])(
    "symptom: %i transient background checkpoint failure(s) aborted a hold-covered stream",
    async (failCount) => {
      let calls = 0;
      const run = createControlledStream(chunk("part-1", 5), {
        renewMs: 20,
        stored: () => {
          calls += 1;
          return calls > failCount;
        },
      });
      const errorLines: string[] = [];
      const origConsoleError = console.error;
      console.error = (line: string) => void errorLines.push(String(line));
      try {
        const response = await run.ask({ stream: true, max_tokens: 300 });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        try {
          expect(await readNext(reader)).toContain("part-1");
          await until(() => run.checkpoints.length >= failCount + 1);
          run.send(chunk("part-2", 25));
          expect(await readNext(reader)).toContain("part-2");
          await until(() => run.checkpoints.at(-1)?.outputTokens === 25n);
          run.finish(30);
          const tail = await drainText(reader);
          expect(tail).toContain("data: [DONE]");
          expect(tail).not.toContain("billing_unavailable");
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      } finally {
        console.error = origConsoleError;
      }
      expect(run.charges).toHaveLength(1);
      expect(run.charges[0]).toMatchObject({
        status: "SETTLED",
        inputTokens: 10n,
        outputTokens: 30n,
        customerCostAtoms: 140_000n,
      });
      expect(run.charges[0]!.errorCode).toBeUndefined();
      expect((await run.org()).holdsCount).toBe(0);
      const retryEvents = errorLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.event === "stream_checkpoint_retry");
      expect(retryEvents.map((entry) => entry.attempt)).toEqual(
        Array.from({ length: failCount }, (_, idx) => idx + 1),
      );
      expect(retryEvents.every((entry) => entry.error_code === "billing_unavailable")).toBe(true);
    },
  );

  test("persistent background checkpoint outage halts a covered stream on the 3rd consecutive failure", async () => {
    const run = createControlledStream(chunk("first", 5), {
      renewMs: 20,
      stored: (item) => item.outputTokens === 5n,
    });
    const response = await run.ask({ stream: true, max_tokens: 300 });
    const reader = response.body!.getReader();
    try {
      expect(await readNext(reader)).toContain("first");
      await until(() => run.checkpoints.length === 1);
      run.send(chunk("second", 50));
      expect(await readNext(reader)).toContain("second");
      await until(() => run.checkpoints.length === 4);
      try {
        run.send(chunk("after-outage", 80));
      } catch {}
      const tail = await drainText(reader);
      expect(tail).not.toContain("after-outage");
      expect(tail).toContain("billing_unavailable");
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    expect(run.charges).toHaveLength(1);
    expect(run.charges[0]).toMatchObject({
      outputTokens: 50n,
      customerCostAtoms: 220_000n,
      errorCode: "billing_unavailable",
    });
    expect((await run.org()).holdsCount).toBe(0);
  });

  test("consecutive failure counter resets after a successful background checkpoint", async () => {
    const outcomes = [false, false, true, false, false, true];
    let index = 0;
    const run = createControlledStream(chunk("wave-1", 5), {
      renewMs: 20,
      stored: () => outcomes[index++] ?? true,
    });
    const response = await run.ask({ stream: true, max_tokens: 300 });
    const reader = response.body!.getReader();
    try {
      expect(await readNext(reader)).toContain("wave-1");
      await until(() => index >= 3);
      run.send(chunk("wave-2", 20));
      expect(await readNext(reader)).toContain("wave-2");
      await until(() => index >= 6);
      run.finish(25);
      const tail = await drainText(reader);
      expect(tail).toContain("data: [DONE]");
      expect(tail).not.toContain("billing_unavailable");
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    expect(run.charges).toHaveLength(1);
    expect(run.charges[0]).toMatchObject({
      outputTokens: 25n,
      customerCostAtoms: 120_000n,
    });
    expect(run.charges[0]!.errorCode).toBeUndefined();
    expect((await run.org()).holdsCount).toBe(0);
  });

  test("uncovered output exceeding hold still fails immediately on the first checkpoint failure without retry", async () => {
    const realFiftyTokens = "word ".repeat(40);
    const run = createControlledStream(chunk(realFiftyTokens, 50), {
      renewMs: 20,
      stored: () => false,
    });
    const response = await run.ask({ stream: true, max_tokens: 5 });
    const text = await response.text();
    expect(text).toContain("billing_unavailable");
    expect(text).not.toContain("word ");
    expect(text).not.toContain("data: [DONE]");
    expect(run.checkpoints).toHaveLength(1);
    expect((await run.org()).holdsCount).toBe(0);
  });

  test("HOLD_EXHAUSTED during background checkpoint stops immediately on the first failure without retry", async () => {
    let calls = 0;
    const stopped: RequestFailure[] = [];
    const checkpoints = createStreamCheckpoints({
      deps: { config: { holdRenewIntervalMs: 10 } } as never,
      accounting: {
        checkpoint: async () => {
          calls += 1;
          return HOLD_EXHAUSTED;
        },
      } as never,
      answer: () => ({}) as never,
      stop: (failure) => void stopped.push(failure),
    });
    checkpoints.notify();
    await until(() => stopped.length === 1);
    await checkpoints.close();
    expect(calls).toBe(1);
    expect(stopped).toEqual([HOLD_EXHAUSTED]);
    expect(checkpoints.failure()).toEqual(HOLD_EXHAUSTED);
  });

  test("synchronous save fails immediately on BILLING_UNAVAILABLE even when background retry tolerance is active", async () => {
    let calls = 0;
    const stopped: RequestFailure[] = [];
    const checkpoints = createStreamCheckpoints({
      deps: { config: { holdRenewIntervalMs: 10 } } as never,
      accounting: {
        checkpoint: async () => {
          calls += 1;
          return BILLING_UNAVAILABLE;
        },
      } as never,
      answer: () => ({}) as never,
      stop: (failure) => void stopped.push(failure),
    });
    const failure = await checkpoints.save();
    await checkpoints.close();
    expect(calls).toBe(1);
    expect(failure).toEqual(BILLING_UNAVAILABLE);
    expect(checkpoints.failure()).toEqual(BILLING_UNAVAILABLE);
    expect(stopped).toEqual([]);
  });

  test("genuinely delivered long output with inflated usage still clamps to delivered estimate and triggers insufficient_balance", async () => {
    const bodyText = "word ".repeat(80);
    const run = createControlledStream(chunk(bodyText, 4_000), { renewMs: 60_000 });
    await run.keepAvailable(100_000n);
    const response = await run.ask({ stream: true, max_tokens: 10 });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("insufficient_balance");
    expect(text).not.toContain("data: [DONE]");
    expect(run.charges).toHaveLength(1);
    expect(run.charges[0]).toMatchObject({
      status: "SETTLED",
      inputTokens: 10n,
      outputTokens: 100n,
      customerCostAtoms: 420_000n,
      errorCode: "insufficient_balance",
      pricingSnapshot: {
        usage_conflict: "output exceeds the requested limit and delivered estimate",
        reported_usage: { input_tokens: "10", output_tokens: "4000" },
      },
    });
  });

  test("unmetered audio responses and hidden-reasoning routes are not falsely clamped over max_tokens", async () => {
    let mode: "unary-audio" | "stream-audio" | "unary-o3" = "unary-audio";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        if (mode === "unary-audio") {
          return Response.json({
            id: "cmpl-audio",
            object: "chat.completion",
            created: 1,
            model: "gpt-4o",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  audio: { id: "aud_1", data: "UklGRg==", transcript: "" },
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 2_000, total_tokens: 2_010 },
          });
        }
        if (mode === "stream-audio") {
          const payload =
            `data: ${JSON.stringify({
              id: "cmpl-audio-stream",
              object: "chat.completion.chunk",
              created: 1,
              model: "gpt-4o",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", audio: { id: "aud_1", data: "UklGRg==" } },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 2_000, total_tokens: 2_010 },
            })}\n\n` + "data: [DONE]\n\n";
          return new Response(payload, { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({
          id: "cmpl-o3",
          object: "chat.completion",
          created: 1,
          model: "o3",
          choices: [
            { index: 0, message: { role: "assistant", content: "42" }, finish_reason: "stop" },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 2_000,
            total_tokens: 2_010,
            completion_tokens_details: { reasoning_tokens: 1_998 },
          },
        });
      },
    });
    cleanups.push(() => void server.stop(true));

    const runCase = async (modelPublicId: string, stream: boolean) => {
      const charges: SettlementItem[] = [];
      const fx = makeGatewayUnitFixture({
        upstreamBaseUrl: `http://127.0.0.1:${server.port}/v1`,
        modelPublicId,
      });
      cleanups.push(() => fx.close());
      const { submit } = fx.deps.settlementBatcher;
      const deps = {
        ...fx.deps,
        settlementBatcher: {
          ...fx.deps.settlementBatcher,
          submit: async (item: SettlementItem) => {
            charges.push(item);
            return submit(item);
          },
        },
      };
      const response = await proxyInferenceRequest({
        deps,
        operation: "chat",
        request: new Request("http://gw.local/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: modelPublicId,
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 50,
            ...(stream ? { stream: true } : {}),
          }),
        }),
      });
      expect(response.status).toBe(200);
      await response.text();
      return charges;
    };

    mode = "unary-audio";
    const unaryAudioCharges = await runCase("gpt-4o", false);
    expect(unaryAudioCharges[0]).toMatchObject({
      outputTokens: 2_000n,
      customerCostAtoms: 8_020_000n,
      pricingSnapshot: { usage_conflict: "output exceeds the requested limit" },
    });
    expect(unaryAudioCharges[0]!.pricingSnapshot?.reported_usage).toBeUndefined();

    mode = "stream-audio";
    const streamAudioCharges = await runCase("gpt-4o", true);
    expect(streamAudioCharges[0]).toMatchObject({
      outputTokens: 2_000n,
      customerCostAtoms: 8_020_000n,
      pricingSnapshot: { usage_conflict: "output exceeds the requested limit" },
    });
    expect(streamAudioCharges[0]!.pricingSnapshot?.reported_usage).toBeUndefined();

    mode = "unary-o3";
    const o3Charges = await runCase("o3", false);
    expect(o3Charges[0]).toMatchObject({
      outputTokens: 2_000n,
      reasoningTokens: 1_998n,
      customerCostAtoms: 8_020_000n,
      pricingSnapshot: { usage_conflict: "output exceeds the requested limit" },
    });
    expect(o3Charges[0]!.pricingSnapshot?.reported_usage).toBeUndefined();
  });

  test.each(["close", "save", "save-error"] as const)(
    "property: %s supersedes transient background checkpoint retries without hiding an exhausted hold",
    async (mode) => {
      for (const background of [undefined, BILLING_UNAVAILABLE, HOLD_EXHAUSTED]) {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<RequestFailure | undefined>();
        const retries: number[] = [];
        const stops: RequestFailure[] = [];
        const foreground = mode === "save-error" ? BILLING_UNAVAILABLE : undefined;
        let calls = 0;
        const checkpoints = createStreamCheckpoints({
          deps: { config: { holdRenewIntervalMs: 10 } } as never,
          accounting: {
            checkpoint: async () => {
              if (++calls > 1) return foreground;
              entered.resolve();
              return release.promise;
            },
          } as never,
          answer: () => ({}) as never,
          stop: (failure) => void stops.push(failure),
          onBackgroundRetry: (_failure, count) => void retries.push(count),
        });
        checkpoints.notify();
        await entered.promise;
        const closing = mode === "close";
        const exhausted = !closing && background === HOLD_EXHAUSTED;
        const completed = closing ? checkpoints.close() : checkpoints.save();
        release.resolve(background);
        const outcome = await completed;
        await checkpoints.close();
        expect(outcome).toEqual(exhausted ? HOLD_EXHAUSTED : foreground);
        expect(checkpoints.failure()).toEqual(exhausted ? HOLD_EXHAUSTED : foreground);
        expect(calls).toBe(closing || exhausted ? 1 : 2);
        expect(retries).toEqual([]);
        expect(stops).toEqual(exhausted ? [HOLD_EXHAUSTED] : []);
      }
    },
  );
});

async function resetAfter(
  parts: Uint8Array[],
  options: {
    review?: boolean;
    rejectSettlement?: boolean;
    preset?: string;
    onExtraRead?: () => void;
    cancel?: () => Promise<void>;
  } = {},
) {
  const fx = makeGatewayUnitFixture({
    upstreamBaseUrl: "https://upstream.example/v1",
    secondUpstreamBaseUrl: "https://backup.example/v1",
    preset: options.preset ?? "openai",
    piiMode: options.review ? "block" : "off",
  });
  try {
    const charges: SettlementItem[] = [];
    let calls = 0;
    let index = 0;
    const upstream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const part = parts[index++];
          if (part) controller.enqueue(part);
          else {
            options.onExtraRead?.();
            controller.error(new Error("Connection reset"));
          }
        },
        cancel() {
          return options.cancel?.();
        },
      },
      { highWaterMark: 0 },
    );
    const response = await proxyInferenceRequest({
      deps: {
        ...fx.deps,
        transport: {
          ...fx.deps.transport,
          tryPrepareDispatchSync: () => null,
          async fetchFast() {
            calls++;
            return {
              fast: false,
              response: new Response(upstream, {
                headers: { "content-type": "text/event-stream" },
              }),
            };
          },
        },
        settlementBatcher: {
          ...fx.deps.settlementBatcher,
          async submit(item) {
            charges.push(item);
            if (options.rejectSettlement) throw new Error("Settlement rejected");
            return fx.deps.settlementBatcher.submit(item);
          },
        },
      },
      operation: "chat",
      request: new Request("http://gw.local/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: fx.model.publicId,
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        }),
      }),
    });
    const text = await response.text();
    expect(calls).toBe(1);
    expect(upstream.locked).toBe(false);
    expect(fx.deps.metrics.renderPrometheus()).toContain("stg_gateway_active_streams 0");
    expect((await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount).toBe(
      0,
    );
    expect(charges).toHaveLength(1);
    return { text, status: response.status, charge: charges[0]! };
  } finally {
    fx.close();
  }
}

test.each([true, false])(
  "property: reset after [DONE] retains every byte split of a terminal delta (review=%s)",
  async (review) => {
    const wire = Buffer.concat([chunk("完整答案", 5, "stop", 12), DONE]);
    for (let cut = 1; cut <= wire.length; cut++) {
      const parts = cut === wire.length ? [wire] : [wire.subarray(0, cut), wire.subarray(cut)];
      const { status, text, charge } = await resetAfter(parts, { review });
      const label = `cut=${cut} ${text}`;
      expect(status, label).toBe(200);
      expect(text.match(/完整答案/g), label).toEqual(["完整答案"]);
      expect(text.match(/data: \[DONE\]/g), label).toEqual(["data: [DONE]"]);
      expect(text, label).not.toContain("event: error");
      expect(charge.errorCode, label).toBeUndefined();
      expect(charge, label).toMatchObject({
        inputTokens: 12n,
        outputTokens: 5n,
        customerCostAtoms: 44_000n,
      });
    }
  },
);

test("a reset after a stop reason loses the answer when the final sentinel is missing", async () => {
  const { text, charge } = await resetAfter([chunk("finished", 5, "stop", 12)]);
  expect(text).toContain("finished");
  expect(text).toContain("data: [DONE]");
  expect(charge.errorCode).toBeUndefined();
  expect(charge.customerCostAtoms).toBe(44_000n);
});

test("a reset after a Gemini trailer keeps the converted answer and trailing usage", async () => {
  const { text, charge } = await resetAfter(
    [
      encode(
        'data: {"candidates":[{"content":{"parts":[{"text":"final answer"}]},"finishReason":"STOP"}]}\n\n',
      ),
      encode(
        'data: {"usageMetadata":{"promptTokenCount":17,"candidatesTokenCount":11,"totalTokenCount":28}}\n\n',
      ),
    ],
    { preset: "gemini" },
  );
  expect(text).toContain("final answer");
  expect(text).toContain("data: [DONE]");
  expect(charge).toMatchObject({ inputTokens: 17n, outputTokens: 11n, customerCostAtoms: 78_000n });
});

test("a transport reset before the protocol ends reports a partial answer", async () => {
  const { text, charge } = await resetAfter([chunk("partial", 5, null, 12)]);
  expect(text).toContain("partial");
  expect(text).toContain("upstream_stream_error");
  expect(text).not.toContain("[DONE]");
  expect(charge).toMatchObject({ customerCostAtoms: 44_000n, errorCode: "upstream_stream_error" });
});

test("a transport reset after [DONE] cannot bypass terminal content review", async () => {
  const { text, charge } = await resetAfter([chunk("alice@example.com", 5, "stop"), DONE], {
    review: true,
  });
  expect(text).toContain("content_blocked");
  expect(text).not.toContain("alice@example.com");
  expect(text).not.toContain("[DONE]");
  expect(charge.errorCode).toBe("content_blocked");
});

test("a transport reset after [DONE] cannot release an unsettled terminal delta", async () => {
  const { text } = await resetAfter([chunk("unsaved", 5, "stop"), DONE], {
    rejectSettlement: true,
  });
  expect(text).toContain("billing_unavailable");
  expect(text).not.toContain("unsaved");
  expect(text).not.toContain("[DONE]");
});

test.each(["same packet", "separate packets", "reviewed"] as const)(
  "property: %s terminal content settles and reaches the client while upstream cleanup is still pending",
  async (mode) => {
    const terminal = chunk("complete", 5, "stop", 12);
    const parts = mode === "same packet" ? [Buffer.concat([terminal, DONE])] : [terminal, DONE];
    const cleanup = Promise.withResolvers<void>();
    let cancelled = false;
    let readPastEnd = false;
    let delivered = false;
    const result = resetAfter(parts, {
      review: mode === "reviewed",
      onExtraRead: () => {
        readPastEnd = true;
      },
      cancel: () => {
        cancelled = true;
        return cleanup.promise;
      },
    });
    const markDelivered = () => {
      delivered = true;
    };
    void result.then(markDelivered, markDelivered);
    try {
      await until(() => delivered);
      const { text, charge } = await result;
      expect(readPastEnd).toBe(false);
      expect(cancelled).toBe(true);
      expect(text.match(/complete/g)).toEqual(["complete"]);
      expect(text.match(/data: \[DONE\]/g)).toEqual(["data: [DONE]"]);
      expect(charge.customerCostAtoms).toBe(44_000n);
      expect(charge.errorCode).toBeUndefined();
    } finally {
      cleanup.resolve();
      await result;
    }
  },
);
