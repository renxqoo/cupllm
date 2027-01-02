import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  type BillingAccuracyFixture,
  chatAnswer,
  type Json,
  startBillingAccuracyFixture,
  USD,
} from "./billing-accuracy-fixture.ts";
import { waitFor } from "./v6-test-infra.ts";

let fx: BillingAccuracyFixture;
let openGate = () => {};

beforeAll(async () => {
  fx = await startBillingAccuracyFixture([
    { name: "chat-m", preset: "deepseek" },
    { name: "claude-m", preset: "anthropic" },
  ]);
}, 60_000);

afterEach(() => openGate());

afterAll(async () => {
  await fx?.stop();
}, 30_000);

function answerWhenOpened(answer: () => Response) {
  const { promise, resolve } = Promise.withResolvers<void>();
  openGate = resolve;
  fx.upstream.calls.length = 0;
  fx.upstream.reply = () => promise.then(answer);
}

function claudeAnswer(input: number, output: number) {
  return Response.json({
    id: "msg",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: input, output_tokens: output },
  });
}

async function reservedAtoms(orgId: string) {
  return (await fx.quotaGuard.inspectOrgState(orgId))!.reservedAtoms;
}

describe("funds held before the upstream answers", () => {
  const emoji = { role: "user", content: "🧿".repeat(4_000) };
  const usage = { prompt_tokens: 12_000, completion_tokens: 100, total_tokens: 12_100 };

  test.each([
    ["symptom: 100 parallel emoji prompts overdrew a $0.02 balance", USD / 50n, 0, USD / 50n],
    ["a $1 balance admits only the prompts it can pay for", USD, 20, USD / 4n],
  ])("%s", async (_name, balance, admitted, remaining) => {
    const { orgId, rawKey } = await fx.seedCustomer(balance);
    answerWhenOpened(() => chatAnswer(usage));
    const statuses: number[] = [];
    const requests = Array.from({ length: 100 }, async () => {
      const response = await fx.send(rawKey, {
        model: "chat-m",
        messages: [emoji],
        max_tokens: 100,
      });
      await response.text();
      statuses.push(response.status);
    });
    await waitFor(async () => (statuses.length === 100 - admitted ? true : null));
    await waitFor(async () => (fx.upstream.calls.length === admitted ? true : null));
    expect(new Set(statuses)).toEqual(new Set([402]));
    openGate();
    await Promise.all(requests);
    expect(statuses.filter((status) => status === 200)).toHaveLength(admitted);
    await fx.drain();
    expect(await fx.cash(orgId)).toBe(remaining);
    expect(await reservedAtoms(orgId)).toBe(0n);
    await fx.expectBooksBalanced();
  });

  test.each([
    ["no cache mark", undefined, 3000n],
    ["a five minute mark", { type: "ephemeral" }, 3750n],
    ["a one hour mark", { type: "ephemeral", ttl: "1h" }, 6000n],
  ])(
    "an explicitly cached prompt with %s is held at the price it can reach",
    async (_name, mark: Json, rate) => {
      for (const count of [128, 4096, 100000]) {
        const digits = "7".repeat(count - 7);
        const { orgId, rawKey } = await fx.seedCustomer();
        answerWhenOpened(() => claudeAnswer(count, 10));
        const pending = fx.send(
          rawKey,
          {
            model: "claude-m",
            max_tokens: 1_000,
            messages: [
              {
                role: "user",
                content: [{ type: "text", text: digits, ...(mark ? { cache_control: mark } : {}) }],
              },
            ],
          },
          { path: "/v1/messages" },
        );
        await waitFor(async () => (fx.upstream.calls.length === 1 ? true : null));
        expect(await reservedAtoms(orgId)).toBe(rate * BigInt(count) + 15_000_000n);
        openGate();
        const response = await pending;
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ content: [{ text: "ok" }] });
        const [charge] = await fx.chargesOnceSettled(orgId);
        expect(charge!.customer).toBe(String(count * 3000 + 150000));
        expect(await reservedAtoms(orgId)).toBe(0n);
        await fx.expectBooksBalanced();
      }
    },
  );
});

describe("funds held once the upstream reports the real input", () => {
  const emoji = { role: "user", content: "🧿".repeat(4_000) };

  test.each([0, 8_000, 12_000, 16_006, 16_007])(
    "a first frame reporting %d input tokens moves the hold",
    async (input) => {
      const before = 63_021_000n;
      const after = input === 0 ? before : BigInt(input) * 3000n + 15_000_000n;
      const { orgId, rawKey } = await fx.seedCustomer();
      const { promise: start, resolve: sendStart } = Promise.withResolvers<void>();
      const { promise: finish, resolve: sendRest } = Promise.withResolvers<void>();
      openGate = () => {
        sendStart();
        sendRest();
      };
      const encoder = new TextEncoder();
      const frame = (event: Json) =>
        encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      fx.upstream.calls.length = 0;
      fx.upstream.reply = () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              await start;
              for (const event of [
                {
                  type: "message_start",
                  message: {
                    id: "msg",
                    type: "message",
                    role: "assistant",
                    model: "m",
                    content: [],
                    usage: { input_tokens: input, output_tokens: 0 },
                  },
                },
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "ok" },
                },
              ])
                controller.enqueue(frame(event));
              await finish;
              for (const event of [
                { type: "content_block_stop", index: 0 },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: { input_tokens: 12_000, output_tokens: 100 },
                },
                { type: "message_stop" },
              ])
                controller.enqueue(frame(event));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      const pending = fx.send(
        rawKey,
        { model: "claude-m", messages: [emoji], max_tokens: 1_000, stream: true },
        { path: "/v1/messages" },
      );
      await waitFor(async () => (fx.upstream.calls.length === 1 ? true : null));
      expect(await reservedAtoms(orgId)).toBe(before);
      sendStart();
      const response = await pending;
      const reader = response.body!.getReader();
      await reader.read();
      await waitFor(async () => ((await reservedAtoms(orgId)) === after ? true : null));
      sendRest();
      while (!(await reader.read()).done);
      const [row] = await fx.chargesOnceSettled(orgId);
      expect(row).toMatchObject({ input: "12000", output: "100", customer: "37500000" });
      await fx.expectBooksBalanced();
    },
  );
});
