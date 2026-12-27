import { afterEach, expect, test } from "bun:test";
import type { SettlementItem } from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import type { Operation } from "@gateway/ai/values";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const encode = (text: string) => new TextEncoder().encode(text);
const chunk = (content: string, outputTokens: number, finish: string | null = null) =>
  encode(
    `data: ${JSON.stringify({
      id: "cmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "gpt-4o",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: finish }],
      usage: {
        prompt_tokens: 10,
        completion_tokens: outputTokens,
        total_tokens: 10 + outputTokens,
      },
    })}\n\n`,
  );
const DONE = encode("data: [DONE]\n\n");

function setup(
  body: () => ReadableStream<Uint8Array>,
  options: {
    direct?: boolean;
    contentType?: string;
    modelPublicId?: string;
    moderationUrl?: string;
    finalError?: string;
    stored?: (item: SettlementItem) => boolean | Promise<boolean>;
    renewMs?: number;
  } = {},
) {
  const {
    direct = false,
    contentType = "text/event-stream",
    finalError,
    stored = () => true,
    renewMs = 20,
    ...fixture
  } = options;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(body(), { headers: { "content-type": contentType } }),
  });
  const checkpoints: SettlementItem[] = [];
  const charges: SettlementItem[] = [];
  const fx = makeGatewayUnitFixture({
    upstreamBaseUrl: `http://127.0.0.1:${server.port}/v1`,
    ...fixture,
  });
  Object.assign(fx.deps.config, { holdRenewIntervalMs: renewMs });
  cleanups.push(() => {
    fx.close();
    void server.stop(true);
  });
  const { submit } = fx.deps.settlementBatcher;
  const deps = {
    ...fx.deps,
    ...(direct && {
      transport: {
        ...fx.deps.transport,
        tryPrepareDispatchSync: () => null,
        fetchFast: async () => ({
          fast: false as const,
          response: new Response(body(), { headers: { "content-type": contentType } }),
        }),
      },
    }),
    settlementBatcher: {
      ...fx.deps.settlementBatcher,
      submit: async (item: SettlementItem) => {
        charges.push(item);
        if (finalError)
          return {
            requestId: item.requestId,
            organizationId: item.organizationId,
            chargeId: null,
            status: "ERROR" as const,
            errorCode: finalError,
            cashDeductedAtoms: 0n,
            grantDeductedAtoms: 0n,
            subDeductedAtoms: 0n,
          };
        return submit(item);
      },
      checkpoint: async (item: SettlementItem) => {
        checkpoints.push(item);
        return stored(item);
      },
    },
  };
  const ask = (
    fields: object = { stream: true },
    { signal, operation = "chat" }: { signal?: AbortSignal; operation?: Operation } = {},
  ) =>
    proxyInferenceRequest({
      deps,
      operation,
      request: new Request("http://gw.local/v1", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: options.modelPublicId ?? "gpt-4o",
          messages: [{ role: "user", content: "hi" }],
          ...fields,
        }),
        ...(signal ? { signal } : {}),
      }),
    });
  const organizationId = fx.apiKeyRecord.organizationId;
  const org = async () => (await fx.quotaGuard.inspectOrgState(organizationId))!;
  return { ask, checkpoints, charges, org, organizationId, quotaGuard: fx.quotaGuard };
}

const until = async (ready: () => boolean) => {
  for (let i = 0; i < 400 && !ready(); i++) await Bun.sleep(5);
  expect(ready()).toBe(true);
};
const costs = (items: readonly SettlementItem[]) => items.map((item) => item.customerCostAtoms);

const roleFrame = encode(
  'data: {"id":"cmpl","choices":[{"index":0,"delta":{"role":"assistant","content":null},"finish_reason":null}]}\n\n',
);

test.each([11, 73, 512])(
  "abort after a role-only frame waits for %i measured input tokens and bills zero output",
  async (input) => {
    const client = new AbortController();
    const { ask, charges, checkpoints, org } = setup(
      () =>
        new ReadableStream(
          {
            start(controller) {
              controller.enqueue(roleFrame);
            },
            pull(controller) {
              client.abort();
              controller.enqueue(
                encode(
                  `data: ${JSON.stringify({ id: "cmpl", choices: [], usage: { prompt_tokens: input } })}\n\n`,
                ),
              );
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
      { direct: true },
    );
    const response = await ask({ stream: true }, { signal: client.signal });
    expect(response.status).toBe(499);
    expect(checkpoints).toHaveLength(0);
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({
      status: "SETTLED",
      inputTokens: BigInt(input),
      outputTokens: 0n,
      errorCode: "client_aborted",
    });
    expect((await org()).holdsCount).toBe(0);
  },
);

test.each([false, true])(
  "abort after a role frame and billable evidence preserves client_aborted with text %s",
  async (withText) => {
    const client = new AbortController();
    const { ask, charges } = setup(
      () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(roleFrame);
            controller.enqueue(
              withText
                ? encode(
                    'data: {"id":"cmpl","choices":[{"index":0,"delta":{"content":"Hello partial output"},"finish_reason":null}]}\n\n',
                  )
                : encode('data: {"id":"cmpl","choices":[],"usage":{"prompt_tokens":11}}\n\n'),
            );
          },
        }),
      { direct: true },
    );
    const response = await ask({ stream: true }, { signal: client.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toContain("assistant");
    if (withText)
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(
        "Hello partial output",
      );
    client.abort();
    await reader.cancel();
    await until(() => charges.length > 0);
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ status: "SETTLED", errorCode: "client_aborted" });
    if (withText) expect(charges[0]!.outputTokens!).toBeGreaterThan(0n);
    else expect(charges[0]).toMatchObject({ inputTokens: 11n, outputTokens: 0n });
  },
);

test.each([1, 2, 8])(
  "%i role frames before a provider error cannot trigger a charge or checkpoint",
  async (count) => {
    const { ask, charges, checkpoints, org } = setup(
      () =>
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < count; i++) {
              controller.enqueue(roleFrame);
            }
            controller.enqueue(
              encode('data: {"error":{"message":"upstream broke","type":"server_error"}}\n\n'),
            );
            controller.close();
          },
        }),
      { direct: true },
    );
    const response = await ask();
    const failure = await response.json();
    expect(charges).toHaveLength(0);
    expect(checkpoints).toHaveLength(0);
    expect(response.status).toBe(503);
    expect(failure).toMatchObject({ error: { code: "provider_stream_error" } });
    expect(await org()).toMatchObject({ holdsCount: 0, reservedAtoms: 0n });
  },
);

test.each(
  [
    [5, 11, 19],
    [6, 50, 51, 120],
    [12, 23, 47, 93, 188],
  ].map((tokens) => ({ tokens })),
)(
  "every delivered prefix has a recoverable cumulative charge before the next renewal $tokens",
  async ({ tokens }) => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const saved: SettlementItem[] = [];
    const { ask, charges } = setup(
      () =>
        new ReadableStream({
          start(c) {
            upstream = c;
            c.enqueue(chunk("part0", tokens[0]!));
          },
        }),
      {
        renewMs: 60_000,
        stored: (item) => {
          saved.push(item);
          return true;
        },
      },
    );
    const reader = (await ask({ stream: true, max_tokens: 300 })).body!.getReader();
    try {
      for (const [index, output] of tokens.entries()) {
        if (index > 0) upstream.enqueue(chunk("part" + index, output));
        const read = await reader.read();
        expect(new TextDecoder().decode(read.value)).toContain("part" + index);
        expect(saved.at(-1)).toMatchObject({
          outputTokens: BigInt(output),
          customerCostAtoms: 20_000n + BigInt(output) * 4_000n,
          errorCode: "gateway_interrupted",
        });
      }
      upstream.enqueue(chunk("", tokens.at(-1)!, "stop"));
      upstream.enqueue(DONE);
      upstream.close();
      while (!(await reader.read()).done);
      expect(charges).toHaveLength(1);
      expect(charges[0]).toMatchObject({
        id: saved[0]!.id,
        createdAt: saved[0]!.createdAt,
        outputTokens: BigInt(tokens.at(-1)!),
      });
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  },
);

test.each(["settlement_claimed", "billing_unavailable", undefined])(
  "text before an error in the same batch requires successful final storage (%s)",
  async (finalError) => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const { ask, checkpoints, charges } = setup(
      () =>
        new ReadableStream({
          start(controller) {
            upstream = controller;
            controller.enqueue(chunk("first", 5));
          },
        }),
      { renewMs: 60_000, ...(finalError && { finalError }) },
    );
    const reader = (await ask()).body!.getReader();
    try {
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toContain("first");
      upstream.enqueue(
        Buffer.concat([
          chunk("next-part", 50),
          encode('data: {"error":{"message":"upstream broke","type":"server_error"}}\n\n'),
        ]),
      );
      upstream.close();
      let text = "";
      for (;;) {
        const read = await reader.read();
        if (read.done) break;
        text += decoder.decode(read.value);
      }
      expect(checkpoints.map((item) => item.outputTokens)).toEqual([5n]);
      expect(charges.map((item) => item.outputTokens)).toEqual([50n]);
      if (finalError) {
        expect(text).not.toContain("next-part");
        expect(text).toContain("billing_unavailable");
      } else {
        expect(text).toContain("next-part");
        expect(text).toContain("provider_stream_error");
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  },
);

test.each([128, 256, 512])(
  "disconnect after the protocol completes must not replace final usage with a %i character estimate",
  async (length) => {
    const client = new AbortController();
    const { ask, checkpoints, charges } = setup(
      () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              Buffer.concat([chunk("a".repeat(length), 16), chunk("", 16, "stop"), DONE]),
            );
          },
        }),
      { renewMs: 60_000 },
    );
    const reader = (await ask({ stream: true }, { signal: client.signal })).body!.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("a".repeat(length));
      client.abort();
      await until(() => charges.length === 1);
      expect([checkpoints[0]?.outputTokens, charges[0]?.outputTokens]).toEqual([16n, 16n]);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  },
);

test("second delivery is withheld if only the first checkpoint was acknowledged", async () => {
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const { ask, charges, org } = setup(
    () =>
      new ReadableStream({
        start(c) {
          upstream = c;
          c.enqueue(chunk("first", 5));
        },
      }),
    { renewMs: 60_000, stored: (item) => item.outputTokens === 5n },
  );
  const reader = (await ask()).body!.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("first");
    upstream.enqueue(chunk("unrecorded", 50));
    const next = new TextDecoder().decode((await reader.read()).value);
    expect(next).not.toContain("unrecorded");
    expect(next).toContain("billing_unavailable");
    expect((await reader.read()).done).toBe(true);
    expect(costs(charges)).toEqual([220_000n]);
    expect((await org()).holdsCount).toBe(0);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
});

test("symptom: the cost of a running stream was only known to the gateway process", async () => {
  const more = Promise.withResolvers<void>();
  const end = Promise.withResolvers<void>();
  const { ask, checkpoints, charges, org } = setup(
    () =>
      new ReadableStream({
        async start(controller) {
          controller.enqueue(chunk("Hello", 5));
          await more.promise;
          controller.enqueue(chunk(" world", 50));
          await end.promise;
          controller.enqueue(chunk("", 60, "stop"));
          controller.enqueue(DONE);
          controller.close();
        },
      }),
  );
  const reader = (await ask()).body!.getReader();
  await reader.read();
  expect(costs(checkpoints)[0]).toBe(40_000n);
  expect(checkpoints[0]).toMatchObject({ status: "SETTLED", errorCode: "gateway_interrupted" });
  more.resolve();
  await reader.read();
  await until(() => costs(checkpoints).at(-1) === 220_000n);
  end.resolve();
  while (!(await reader.read()).done);
  expect(costs(charges)).toEqual([260_000n]);
  expect(charges[0]!.errorCode).toBeUndefined();
  const identities = new Set(
    [...checkpoints, ...charges].map((item) => `${item.id} ${item.createdAt}`),
  );
  expect(identities.size).toBe(1);
  const recorded = checkpoints.length;
  await Bun.sleep(60);
  expect(checkpoints).toHaveLength(recorded);
  expect((await org()).holdsCount).toBe(0);
});

test("symptom: an answer kept streaming while its cost could not be stored anywhere", async () => {
  let stored = true;
  const endless = () =>
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        controller.enqueue(chunk("Hello", 5));
        await Bun.sleep(5);
      },
    });
  const running = setup(endless, { stored: () => stored });
  const response = await running.ask();
  const text = response.text();
  await until(() => running.checkpoints.length > 0);
  stored = false;
  expect(await text).toContain("billing_unavailable");
  expect(running.charges).toHaveLength(1);

  const refused = await (await running.ask()).text();
  expect(refused).toContain("billing_unavailable");
  expect(refused).not.toContain("Hello");
});

test.each([
  { name: "stops when the balance cannot cover it", spare: 100_000n, stops: true },
  {
    name: "continues when current cost fits but the growth buffer does not",
    spare: 300_000n,
    stops: false,
  },
  { name: "goes on when the balance covers it", spare: 1_000_000n, stops: false },
])("a stream that costs more than its hold $name", async ({ spare, stops }) => {
  const end = Promise.withResolvers<void>();
  const { ask, charges, checkpoints, org, organizationId, quotaGuard } = setup(
    () =>
      new ReadableStream({
        async start(controller) {
          controller.enqueue(chunk("Hello", 50));
          await end.promise;
          try {
            controller.enqueue(chunk("", 60, "stop"));
            controller.enqueue(DONE);
            controller.close();
          } catch {}
        },
      }),
  );
  const { availAtoms } = await org();
  const others = await quotaGuard.reserve({
    organizationId,
    requestId: fastUuidV7(),
    maxEstAtoms: availAtoms - spare,
  });
  expect(others.status).toBe("OK");
  const response = await ask({ stream: true, max_tokens: 5 });
  expect(response.status).toBe(200);
  const text = response.text();
  if (!stops) {
    await until(() => checkpoints.length >= 2);
    expect((await org()).reservedAtoms - (availAtoms - spare)).toBeGreaterThanOrEqual(220_000n);
  }
  end.resolve();
  expect(await text).toContain("Hello");
  expect(await text).toContain(stops ? "insufficient_balance" : "[DONE]");
  expect(costs(charges)).toEqual([stops ? 220_000n : 260_000n]);
});

test.each(["checkpoint", "unavailable", "missing", "stale"])(
  "an uncovered stream must stop on billing failure (%s)",
  async (kind) => {
    const end = Promise.withResolvers<void>();
    const { ask, quotaGuard, charges, org, checkpoints } = setup(
      () =>
        new ReadableStream({
          async start(controller) {
            controller.enqueue(chunk("Hello", 50));
            await end.promise;
            if (controller.desiredSize === 0) return;
            controller.enqueue(chunk("", 60, "stop"));
            controller.enqueue(DONE);
            controller.close();
          },
        }),
      {
        stored: () => {
          if (kind === "checkpoint") throw new Error("checkpoint rejected");
          return true;
        },
      },
    );
    if (kind !== "checkpoint")
      quotaGuard.topUpHold = async () => {
        if (kind === "unavailable") throw new Error("Redis unavailable");
        return { status: "REJECT", reason: kind === "missing" ? "HOLD_NOT_FOUND" : "STALE_EXPIRY" };
      };
    const text = (await ask({ stream: true, max_tokens: 5 })).text();
    await until(() => checkpoints.length > 0);
    end.resolve();
    const result = await text;
    expect(result).toContain("billing_unavailable");
    expect(result).not.toContain("Hello");
    expect(result).not.toContain("[DONE]");
    expect(costs(charges)).toEqual([220_000n]);
    expect((await org()).holdsCount).toBe(0);
  },
);

test("symptom: an answer that arrived after its client left was not billed", async () => {
  const client = new AbortController();
  const { ask, charges, org } = setup(
    () =>
      new ReadableStream({
        async start(controller) {
          controller.enqueue(encode(" "));
          await Bun.sleep(20);
          client.abort();
          await Bun.sleep(20);
          controller.enqueue(
            encode(
              JSON.stringify({
                id: "cmpl-1",
                object: "chat.completion",
                created: 1,
                model: "gpt-4o",
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: "Hello" },
                    finish_reason: "stop",
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              }),
            ),
          );
          controller.close();
        },
      }),
    { contentType: "application/json" },
  );
  await ask({ stream: false }, { signal: client.signal });
  expect(costs(charges)).toEqual([40_000n]);
  expect(charges[0]!.errorCode).toBe("client_aborted");
  expect((await org()).holdsCount).toBe(0);
});

test("symptom: content held back for review was free if the client left before it was shown", async () => {
  const review = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ action: "allow" }),
  });
  cleanups.push(() => void review.stop(true));
  const client = new AbortController();
  const { ask, charges, org } = setup(
    () =>
      new ReadableStream({
        async start(controller) {
          controller.enqueue(chunk("a", 5));
          await Bun.sleep(40);
          client.abort();
        },
      }),
    { moderationUrl: `http://127.0.0.1:${review.port}/` },
  );
  const response = await ask({ stream: true }, { signal: client.signal });
  await response.text().catch(() => undefined);
  await until(() => charges.length === 1);
  expect(costs(charges)).toEqual([40_000n]);
  expect((await org()).holdsCount).toBe(0);
});

test("symptom: speech generated before the client left was not billed", async () => {
  const client = new AbortController();
  const { ask, charges, org } = setup(
    () =>
      new ReadableStream({
        async start(controller) {
          controller.enqueue(encode('data: {"type":"speech.audio.delta","audio":"aa"}\n\n'));
          await Bun.sleep(40);
          client.abort();
        },
      }),
    { modelPublicId: "tts-1" },
  );
  const response = await ask(
    { input: "hello", voice: "alloy", stream_format: "sse" },
    { signal: client.signal, operation: "speech" },
  );
  expect(response.status).toBe(499);
  expect(charges).toHaveLength(1);
  expect(charges[0]).toMatchObject({ status: "SETTLED", errorCode: "client_aborted" });
  expect(charges[0]!.customerCostAtoms).toBe(2_000n * charges[0]!.inputTokens!);
  expect(charges[0]!.inputTokens).toBeGreaterThan(0n);
  expect((await org()).holdsCount).toBe(0);
});
