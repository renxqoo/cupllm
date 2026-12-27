import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  type BillingAccuracyFixture,
  type Json,
  startBillingAccuracyFixture,
  USD,
} from "./billing-accuracy-fixture.ts";
import { waitFor } from "./v6-test-infra.ts";

let fx: BillingAccuracyFixture;
let openGate = () => {};

beforeAll(async () => {
  fx = await startBillingAccuracyFixture([
    { name: "gpt-4.1", preset: "openai" },
    { name: "unprofiled", preset: "openai" },
    { name: "claude-haiku-4-5", preset: "anthropic" },
  ]);
}, 60_000);

afterEach(() => openGate());

afterAll(async () => {
  await fx?.stop();
}, 30_000);

const messages = [{ role: "user", content: "hi" }];
const HELD_SEGMENT = 27_000n + 1_024n * 15_000n;
const HELD_IN_FULL = 27_000n + 8_192n * 15_000n;

function chunk(body: Json) {
  return new TextEncoder().encode(
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", ...body })}\n\n`,
  );
}

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  openGate = resolve;
  return promise;
}

function streamed(parts: readonly string[], usage: Json, before?: Promise<void>) {
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const content of parts)
          controller.enqueue(chunk({ choices: [{ index: 0, delta: { content } }] }));
        await before;
        controller.enqueue(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
        controller.enqueue(chunk({ choices: [], usage }));
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function reservedAtoms(orgId: string) {
  return (await fx.quotaGuard.inspectOrgState(orgId))!.reservedAtoms;
}

const usage = { prompt_tokens: 9, completion_tokens: 10, total_tokens: 19 };

describe("output held one segment at a time", () => {
  test("symptom: $1 admitted only 9 parallel chats that set no output limit", async () => {
    const { orgId, rawKey } = await fx.seedCustomer(USD);
    const opened = gate();
    fx.upstream.calls.length = 0;
    fx.upstream.reply = () => opened.then(() => streamed(["ok"], usage));
    const statuses: number[] = [];
    const requests = Array.from({ length: 100 }, async () => {
      const response = await fx.send(rawKey, { model: "gpt-4.1", messages, stream: true });
      statuses.push(response.status);
      await response.text();
    });
    await waitFor(
      async () =>
        fx.upstream.calls.length + statuses.filter((status) => status === 402).length === 100
          ? true
          : null,
      15_000,
    );
    expect(fx.upstream.calls).toHaveLength(65);
    expect(await reservedAtoms(orgId)).toBe(USD - 10_000n);
    const limits = fx.upstream.calls.map(
      ({ body }) => body.max_completion_tokens ?? body.max_tokens,
    );
    expect(limits.filter((limit) => limit === 1_013)).toHaveLength(1);
    openGate();
    await Promise.all(requests);
    expect(statuses.filter((status) => status === 200)).toHaveLength(65);
    const rows = await fx.chargesOnceSettled(orgId);
    expect(rows).toHaveLength(65);
    expect(rows.every(({ customer }) => customer === "177000")).toBe(true);
    await fx.expectBooksBalanced();
  }, 60_000);

  test.each([
    ["a model that never thinks", "gpt-4.1", {}, HELD_SEGMENT],
    ["a model whose thinking is unknown", "unprofiled", {}, HELD_IN_FULL],
    ["several answers", "gpt-4.1", { n: 2 }, 27_000n + 2n * 8_192n * 15_000n],
    ["an answer sent at once", "gpt-4.1", { stream: false }, HELD_IN_FULL],
  ])("%s holds %#", async (_name, model, extra, held) => {
    const { orgId, rawKey } = await fx.seedCustomer();
    const opened = gate();
    fx.upstream.calls.length = 0;
    fx.upstream.reply = () => opened.then(() => new Response("{}", { status: 400 }));
    const pending = fx.send(rawKey, { model, messages, stream: true, ...extra });
    await waitFor(async () => (fx.upstream.calls.length === 1 ? true : null));
    expect(await reservedAtoms(orgId)).toBe(held);
    openGate();
    await (await pending).text();
    await waitFor(async () => ((await reservedAtoms(orgId)) === 0n ? true : null));
  });

  test("a disabled segment holds the whole output", async () => {
    await fx.setSetting("reservation_output_segment_tokens", 0);
    const baseUrl = await fx.startGateway("gw-segments-off");
    await fx.db`DELETE FROM public.platform_settings WHERE key = 'reservation_output_segment_tokens'`;
    const { orgId, rawKey } = await fx.seedCustomer();
    const opened = gate();
    fx.upstream.calls.length = 0;
    fx.upstream.reply = () => opened.then(() => streamed(["ok"], usage));
    const pending = fx.send(rawKey, { model: "gpt-4.1", messages, stream: true }, { baseUrl });
    await waitFor(async () => (fx.upstream.calls.length === 1 ? true : null));
    expect(await reservedAtoms(orgId)).toBe(HELD_IN_FULL);
    openGate();
    await (await pending).text();
  });

  test("a long answer holds another segment beyond what it has generated", async () => {
    const { orgId, rawKey } = await fx.seedCustomer();
    const opened = gate();
    fx.upstream.reply = () =>
      streamed(["7".repeat(1_500)], { ...usage, completion_tokens: 1_500 }, opened);
    const response = await fx.send(rawKey, { model: "gpt-4.1", messages, stream: true });
    const reader = response.body!.getReader();
    await reader.read();
    const held = await waitFor(async () => {
      const atoms = await reservedAtoms(orgId);
      return atoms > HELD_SEGMENT ? atoms : null;
    });
    expect(held).toBe(24_000n + (1_500n + 1_024n) * 15_000n);
    openGate();
    while (!(await reader.read()).done);
    const [row] = await fx.chargesOnceSettled(orgId);
    expect(row).toMatchObject({ output: "1500", customer: "22527000" });
    await fx.expectBooksBalanced();
  });

  test.each([1025, 1500, 2048])(
    "first measured input must not shrink the hold below %i digits already delivered",
    async (size) => {
      const { orgId, rawKey } = await fx.seedCustomer();
      const opened = gate();
      const content = "7".repeat(size);
      fx.upstream.reply = () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(
                chunk({ choices: [{ index: 0, delta: { content } }], usage: { prompt_tokens: 9 } }),
              );
              await opened;
              controller.enqueue(
                chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
              );
              controller.enqueue(
                chunk({
                  choices: [],
                  usage: { prompt_tokens: 9, completion_tokens: size, total_tokens: size + 9 },
                }),
              );
              controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      const response = await fx.send(rawKey, { model: "gpt-4.1", messages, stream: true });
      const reader = response.body!.getReader();
      try {
        expect(new TextDecoder().decode((await reader.read()).value)).toContain(content);
        expect(await reservedAtoms(orgId)).toBeGreaterThanOrEqual(27000n + BigInt(size) * 15000n);
      } finally {
        openGate();
        while (!(await reader.read()).done);
        await fx.chargesOnceSettled(orgId);
      }
    },
  );

  test.each([64, 128, 256])(
    "small digit batches must stop at the funded segment even when the ordinary estimate fits (%i)",
    async (size) => {
      const { orgId, rawKey } = await fx.seedCustomer(HELD_SEGMENT);
      let upstream!: ReadableStreamDefaultController<Uint8Array>;
      const digit = "7".repeat(size);
      const send = () =>
        upstream.enqueue(chunk({ choices: [{ index: 0, delta: { content: digit } }] }));
      fx.upstream.reply = () =>
        new Response(
          new ReadableStream({
            start(controller) {
              upstream = controller;
              send();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      const response = await fx.send(rawKey, { model: "gpt-4.1", messages, stream: true });
      const reader = response.body!.getReader();
      try {
        for (let generated = 0; generated < 1_024; generated += size) {
          if (generated > 0) send();
          expect(new TextDecoder().decode((await reader.read()).value)).toContain(digit);
        }
        send();
        const last = new TextDecoder().decode((await reader.read()).value);
        expect(last).toContain("insufficient_balance");
        expect(last).not.toContain(digit);
        expect((await reader.read()).done).toBe(true);
        const [row] = await fx.chargesOnceSettled(orgId);
        expect(row).toMatchObject({
          output: String((1_024 + size) / 4),
          errorCode: "insufficient_balance",
        });
        expect(await reservedAtoms(orgId)).toBe(0n);
        await fx.expectBooksBalanced();
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    },
  );

  test("an answer the balance cannot extend stops and never overdraws", async () => {
    const balance = 30_000_000n;
    const { orgId, rawKey } = await fx.seedCustomer(balance);
    let upstream: ReadableStreamDefaultController<Uint8Array>;
    const generate = () => {
      try {
        upstream.enqueue(
          chunk({ choices: [{ index: 0, delta: { content: "word ".repeat(100) } }] }),
        );
      } catch {}
    };
    fx.upstream.reply = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            upstream = controller;
            generate();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const response = await fx.send(rawKey, { model: "gpt-4.1", messages, stream: true });
    let received = "";
    for await (const bytes of response.body!) {
      received += new TextDecoder().decode(bytes);
      generate();
    }
    expect(received).toContain("insufficient_balance");
    const [row] = await fx.chargesOnceSettled(orgId);
    expect(row).toMatchObject({ errorCode: "insufficient_balance" });
    expect(BigInt(row!.customer)).toBeGreaterThan(HELD_SEGMENT);
    const { availAtoms, reservedAtoms: left } = (await fx.quotaGuard.inspectOrgState(orgId))!;
    expect(left).toBe(0n);
    expect(availAtoms).toBeGreaterThanOrEqual(0n);
    expect(availAtoms).toBeLessThan(balance / 2n);
    await fx.expectBooksBalanced();
  });
});
