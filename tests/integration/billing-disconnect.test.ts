import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  ANSWER,
  type BillingAccuracyFixture,
  chatAnswer,
  type Json,
  startBillingAccuracyFixture,
  USD,
} from "./billing-accuracy-fixture.ts";
import { waitFor } from "./v6-test-infra.ts";

let fx: BillingAccuracyFixture;

beforeAll(async () => {
  fx = await startBillingAccuracyFixture([
    { name: "chat-m", preset: "deepseek" },
    { name: "claude-m", preset: "anthropic" },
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

async function leaveBeforeTheAnswer(rawKey: string, answer: () => Response) {
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  fx.upstream.calls.length = 0;
  fx.upstream.reply = () => gate.then(answer);
  const client = new AbortController();
  const request = fx
    .send(rawKey, { model: "chat-m", messages, max_tokens: 1_000 }, { signal: client.signal })
    .catch(() => undefined);
  await waitFor(async () => (fx.upstream.calls.length === 1 ? true : null));
  client.abort();
  await request;
  open();
}

const encoder = new TextEncoder();

function claudeStream(parts: readonly { gate?: Promise<unknown>; events: readonly Json[] }[]) {
  let aborted = 0;
  const response = new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(": keep-alive\n\n"));
        for (const { gate, events } of parts) {
          await gate;
          for (const event of events)
            controller.enqueue(
              encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
            );
        }
      },
      cancel() {
        aborted++;
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
  return { response, aborted: () => aborted };
}

const messageStart = {
  type: "message_start",
  message: {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "m",
    content: [],
    usage: { input_tokens: 12_000, output_tokens: 0 },
  },
};
const textStart = {
  type: "content_block_start",
  index: 0,
  content_block: { type: "text", text: "" },
};
const textDelta = {
  type: "content_block_delta",
  index: 0,
  delta: { type: "text_delta", text: ANSWER },
};

describe("a client that leaves still pays for what the upstream produced", () => {
  test("symptom: unary answers were free when the client left first", async () => {
    const { orgId, rawKey } = await fx.seedCustomer();
    for (let index = 1; index <= 10; index++) {
      await leaveBeforeTheAnswer(rawKey, () => chatAnswer(usage));
      await fx.chargesOnceSettled(orgId, index);
    }
    const rows = await fx.charges(orgId);
    expect(rows).toHaveLength(10);
    expect(new Set(rows.map((row) => row.errorCode))).toEqual(new Set(["client_aborted"]));
    expect(await fx.cash(orgId)).toBe(905_800_000n);
    expect(rows.reduce((sum, row) => sum + BigInt(row.supplierUsd), 0n)).toBe(62_800_000n);
    await fx.expectBooksBalanced();
  });

  test("an upstream failure after the client left is free and is not tried elsewhere", async () => {
    const { orgId, rawKey } = await fx.seedCustomer();
    await leaveBeforeTheAnswer(rawKey, () => Response.json({ error: {} }, { status: 500 }));
    await waitFor(async () =>
      (await fx.quotaGuard.inspectOrgState(orgId))?.holdsCount === 0 ? true : null,
    );
    expect(await fx.charges(orgId)).toHaveLength(0);
    expect(fx.upstream.calls).toHaveLength(1);
    expect(await fx.cash(orgId)).toBe(USD);
    await fx.expectBooksBalanced();
  });

  test("a stream stopped by the client pays the real input and the text generated so far", async () => {
    const { orgId, rawKey } = await fx.seedCustomer();
    const upstream = claudeStream([{ events: [messageStart, textStart, textDelta] }]);
    fx.upstream.reply = () => upstream.response;
    const client = new AbortController();
    const response = await fx.send(
      rawKey,
      { model: "claude-m", messages, max_tokens: 1_000, stream: true },
      { path: "/v1/messages", signal: client.signal },
    );
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes(ANSWER)) {
      const { value } = await reader.read();
      text += new TextDecoder().decode(value);
    }
    client.abort();
    await reader.cancel().catch(() => undefined);
    const [row] = await fx.chargesOnceSettled(orgId);
    expect(row).toMatchObject({
      input: "12000",
      output: "17",
      customer: "36255000",
      supplierUsd: "24170000",
      errorCode: "client_aborted",
    });
    await waitFor(async () => (upstream.aborted() === 1 ? true : null));
    await fx.expectBooksBalanced();
  });

  test("symptom: a stream left before its first frame was free although the upstream had read the prompt", async () => {
    const { orgId, rawKey } = await fx.seedCustomer();
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const upstream = claudeStream([{ gate, events: [messageStart] }]);
    fx.upstream.calls.length = 0;
    fx.upstream.reply = () => upstream.response;
    const client = new AbortController();
    const request = fx
      .send(
        rawKey,
        { model: "claude-m", messages, max_tokens: 1_000, stream: true },
        { path: "/v1/messages", signal: client.signal },
      )
      .catch(() => undefined);
    await waitFor(async () => (fx.upstream.calls.length === 1 ? true : null));
    await Bun.sleep(50);
    client.abort();
    await request;
    await Bun.sleep(50);
    open();
    const [row] = await fx.chargesOnceSettled(orgId);
    expect(row).toMatchObject({
      input: "12000",
      output: "0",
      customer: "36000000",
      supplierUsd: "24000000",
      errorCode: "client_aborted",
    });
    await waitFor(async () => (upstream.aborted() === 1 ? true : null));
    await fx.expectBooksBalanced();
  });
});
