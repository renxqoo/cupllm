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
const chunk = (content: string, outputTokens: number, finish: string | null = null, input = 10) =>
  encode(
    `data: ${JSON.stringify({
      id: "cmpl-1",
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
  const makeRes = () => new Response(body(), { headers: { "content-type": contentType } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: makeRes });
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
        fetchFast: async () => ({ fast: false as const, response: makeRes() }),
      },
    }),
    settlementBatcher: {
      ...fx.deps.settlementBatcher,
      submit: async (item: SettlementItem) => {
        charges.push(item);
        return finalError
          ? {
              requestId: item.requestId,
              organizationId: item.organizationId,
              chargeId: null,
              status: "ERROR" as const,
              errorCode: finalError,
              cashDeductedAtoms: 0n,
              grantDeductedAtoms: 0n,
              subDeductedAtoms: 0n,
            }
          : submit(item);
      },
      checkpoint: async (item: SettlementItem) => (checkpoints.push(item), stored(item)),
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

type Reader = ReadableStreamDefaultReader<Uint8Array>;
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 400 && !ready(); i++) await Bun.sleep(5);
  expect(ready()).toBe(true);
};
const costs = (items: readonly SettlementItem[]) => items.map((item) => item.customerCostAtoms);
const outputs = (items: readonly SettlementItem[]) => items.map((item) => item.outputTokens);
const decode = (bytes?: Uint8Array) => new TextDecoder().decode(bytes);
const readNext = async (reader: Reader) => decode((await reader.read()).value);
const drainText = async (reader: Reader) => {
  const decoder = new TextDecoder();
  let text = "";
  for (let r = await reader.read(); !r.done; r = await reader.read())
    text += decoder.decode(r.value);
  return text;
};
const streamOf = (start: (c: ReadableStreamDefaultController<Uint8Array>) => unknown) => () =>
  new ReadableStream<Uint8Array>({ start });
function controlled(first: Uint8Array, options: Parameters<typeof setup>[1] = {}) {
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const ctx = setup(
    streamOf((c) => {
      upstream = c;
      c.enqueue(first);
    }),
    options,
  );
  return {
    ...ctx,
    send: (bytes: Uint8Array) => upstream.enqueue(bytes),
    close: () => upstream.close(),
    finish: (outputTokens: number, inputTokens = 10) => {
      upstream.enqueue(chunk("", outputTokens, "stop", inputTokens));
      upstream.enqueue(DONE);
      upstream.close();
    },
  };
}
function stallOn(match: (item: SettlementItem) => boolean) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cleanups.push(() => release.resolve());
  return {
    entered: entered.promise,
    release: () => release.resolve(),
    stored: async (item: SettlementItem) => {
      if (match(item)) {
        entered.resolve();
        await release.promise;
      }
      return true;
    },
  };
}
const slackMessages = [{ role: "user", content: "7".repeat(4_000) }];
type Guard = ReturnType<typeof makeGatewayUnitFixture>["quotaGuard"];
function spyShrinks(quotaGuard: Guard) {
  const targets: bigint[] = [];
  const orig = quotaGuard.shrinkHold.bind(quotaGuard);
  quotaGuard.shrinkHold = async (orgId, requestId, targetAtoms) => {
    targets.push(targetAtoms);
    return orig(orgId, requestId, targetAtoms);
  };
  return targets;
}
async function holdAllExcept(quotaGuard: Guard, organizationId: string, keepAtoms: bigint) {
  const { availAtoms, reservedAtoms } = (await quotaGuard.inspectOrgState(organizationId))!;
  const take = availAtoms - reservedAtoms - keepAtoms;
  if (take <= 0n) return 0n;
  const res = await quotaGuard.reserve({
    organizationId,
    requestId: fastUuidV7(),
    maxEstAtoms: take,
  });
  expect(res.status).toBe("OK");
  return take;
}
async function withReader(
  response: Promise<Response>,
  run: (reader: ReadableStreamDefaultReader<Uint8Array>) => Promise<void>,
) {
  const reader = (await response).body!.getReader();
  try {
    await run(reader);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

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
      streamOf((controller) => {
        controller.enqueue(roleFrame);
        controller.enqueue(
          encode(
            withText
              ? 'data: {"id":"cmpl","choices":[{"index":0,"delta":{"content":"Hello partial output"},"finish_reason":null}]}\n\n'
              : 'data: {"id":"cmpl","choices":[],"usage":{"prompt_tokens":11}}\n\n',
          ),
        );
      }),
      { direct: true },
    );
    const response = await ask({ stream: true }, { signal: client.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decode(first.value)).toContain("assistant");
    if (withText) expect(await readNext(reader)).toContain("Hello partial output");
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
      streamOf((controller) => {
        for (let i = 0; i < count; i++) controller.enqueue(roleFrame);
        controller.enqueue(
          encode('data: {"error":{"message":"upstream broke","type":"server_error"}}\n\n'),
        );
        controller.close();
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
    const saved: SettlementItem[] = [];
    const { ask, charges, send, finish } = controlled(chunk("part0", tokens[0]!), {
      renewMs: 60_000,
      stored: (item) => {
        saved.push(item);
        return true;
      },
    });
    await withReader(ask({ stream: true, max_tokens: 300 }), async (reader) => {
      for (const [index, output] of tokens.entries()) {
        if (index > 0) send(chunk("part" + index, output));
        expect(await readNext(reader)).toContain("part" + index);
        await until(() => saved.at(-1)?.outputTokens === BigInt(output));
        expect(saved.at(-1)).toMatchObject({
          outputTokens: BigInt(output),
          customerCostAtoms: 20_000n + BigInt(output) * 4_000n,
          errorCode: "gateway_interrupted",
        });
      }
      finish(tokens.at(-1)!);
      while (!(await reader.read()).done);
      expect(charges).toHaveLength(1);
      expect(charges[0]).toMatchObject({
        id: saved[0]!.id,
        createdAt: saved[0]!.createdAt,
        outputTokens: BigInt(tokens.at(-1)!),
      });
    });
  },
);

test.each(["settlement_claimed", "billing_unavailable", undefined])(
  "text before an error in the same batch requires successful final storage (%s)",
  async (finalError) => {
    const { ask, checkpoints, charges, send, close } = controlled(chunk("first", 5), {
      renewMs: 60_000,
      ...(finalError && { finalError }),
    });
    await withReader(ask(), async (reader) => {
      expect(await readNext(reader)).toContain("first");
      await until(() => checkpoints.length === 1);
      send(
        Buffer.concat([
          chunk("next-part", 50),
          encode('data: {"error":{"message":"upstream broke","type":"server_error"}}\n\n'),
        ]),
      );
      close();
      const text = await drainText(reader);
      expect(outputs(checkpoints)).toEqual([5n]);
      expect(outputs(charges)).toEqual([50n]);
      if (finalError) {
        expect(text).not.toContain("next-part");
        expect(text).toContain("billing_unavailable");
      } else {
        expect(text).toContain("next-part");
        expect(text).toContain("provider_stream_error");
      }
    });
  },
);

test.each([128, 256, 512])(
  "disconnect after the protocol completes must not replace final usage with a %i character estimate",
  async (length) => {
    const client = new AbortController();
    const first = chunk("a".repeat(length), 15);
    const body = Buffer.concat([first, chunk("b", 16), chunk("", 16, "stop"), DONE]);
    const { ask, checkpoints, charges } = controlled(body, { renewMs: 60_000 });
    await withReader(ask({ stream: true }, { signal: client.signal }), async (reader) => {
      expect(await readNext(reader)).toContain("a".repeat(length));
      await until(() => checkpoints.length === 1);
      client.abort();
      await until(() => charges.length === 1);
      expect(outputs(checkpoints)).toEqual([16n]);
      expect(charges[0]).toMatchObject({ outputTokens: 16n, errorCode: "client_aborted" });
    });
  },
);

test("covered frames deliver non-blocking while persistence is stalled and coalesce via latest-wins before final [DONE]", async () => {
  const gate = stallOn((item) => item.outputTokens === 5n);
  const { ask, checkpoints, charges, org, send, finish } = controlled(chunk("frame-1", 5), {
    renewMs: 60_000,
    stored: gate.stored,
  });
  await withReader(ask({ stream: true, max_tokens: 300 }), async (reader) => {
    expect(await readNext(reader)).toContain("frame-1");
    await gate.entered;
    for (const [label, tokens] of [
      ["frame-2", 15],
      ["frame-3", 30],
      ["frame-4", 60],
    ] as const) {
      send(chunk(label, tokens));
      expect(await readNext(reader)).toContain(label);
    }
    expect(outputs(checkpoints)).toEqual([5n]);
    gate.release();
    await until(() => checkpoints.length === 2);
    expect(outputs(checkpoints)).toEqual([5n, 60n]);
    finish(60);
    expect(await drainText(reader)).toContain("[DONE]");
    expect(costs(charges)).toEqual([260_000n]);
    const ids = new Set([...checkpoints, ...charges].map((item) => `${item.id} ${item.createdAt}`));
    expect(ids.size).toBe(1);
    expect((await org()).holdsCount).toBe(0);
  });
});

test("background persistence failure halts subsequent covered deliveries with billing_unavailable", async () => {
  const { ask, checkpoints, charges, org, send } = controlled(chunk("first", 5), {
    renewMs: 20,
    stored: (item) => item.outputTokens === 5n,
  });
  await withReader(ask(), async (reader) => {
    expect(await readNext(reader)).toContain("first");
    await until(() => checkpoints.length === 1);
    send(chunk("second", 50));
    expect(await readNext(reader)).toContain("second");
    await until(() => checkpoints.length === 4);
    try {
      send(chunk("after-failure", 80));
    } catch {}
    const rest = await drainText(reader);
    expect(rest).not.toContain("after-failure");
    expect(rest).toContain("billing_unavailable");
    expect(costs(charges)).toEqual([220_000n]);
    expect((await org()).holdsCount).toBe(0);
  });
});

test("mid-stream transition beyond the hold blocks synchronously and refuses uncovered delivery", async () => {
  const gate = stallOn((item) => item.outputTokens === 5n);
  const { ask, checkpoints, charges, org, organizationId, quotaGuard, send } = controlled(
    chunk("covered-1", 5),
    { renewMs: 60_000, stored: gate.stored },
  );
  await holdAllExcept(quotaGuard, organizationId, 100_000n);
  await withReader(ask({ stream: true, max_tokens: 10 }), async (reader) => {
    expect(await readNext(reader)).toContain("covered-1");
    await gate.entered;
    send(chunk("covered-2", 8));
    expect(await readNext(reader)).toContain("covered-2");
    send(chunk("uncovered-3", 50));
    let resolved = false;
    const blockedRead = reader.read().then((res) => ((resolved = true), res));
    await Bun.sleep(25);
    expect(resolved).toBe(false);
    gate.release();
    const text = decode((await blockedRead).value);
    expect(text).not.toContain("uncovered-3");
    expect(text).toContain("insufficient_balance");
    expect((await reader.read()).done).toBe(true);
    expect(outputs(checkpoints)).toEqual([5n, 50n]);
    expect(costs(charges)).toEqual([220_000n]);
    expect((await org()).holdsCount).toBe(1);
  });
});

test("stream completion drains the in-flight checkpoint and gates [DONE] on final settlement", async () => {
  const gate = stallOn(() => true);
  const { ask, checkpoints, charges, org, finish } = controlled(chunk("hello", 5), {
    renewMs: 60_000,
    stored: gate.stored,
  });
  await withReader(ask({ stream: true, max_tokens: 100 }), async (reader) => {
    expect(await readNext(reader)).toContain("hello");
    await gate.entered;
    finish(12);
    let done = false;
    const draining = drainText(reader).then((tail) => ((done = true), tail));
    await Bun.sleep(25);
    expect(done).toBe(false);
    expect(charges).toHaveLength(0);
    gate.release();
    expect(await draining).toContain("[DONE]");
    expect(outputs(checkpoints)).toEqual([5n]);
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({
      id: checkpoints[0]!.id,
      createdAt: checkpoints[0]!.createdAt,
      outputTokens: 12n,
    });
    expect((await org()).holdsCount).toBe(0);
  });
});

test("symptom: the cost of a running stream was only known to the gateway process", async () => {
  const { ask, checkpoints, charges, org, send, finish } = controlled(chunk("Hello", 5));
  await withReader(ask(), async (reader) => {
    await reader.read();
    await until(() => checkpoints.length > 0);
    expect(costs(checkpoints)[0]).toBe(40_000n);
    expect(checkpoints[0]).toMatchObject({ status: "SETTLED", errorCode: "gateway_interrupted" });
    send(chunk(" world", 50));
    await reader.read();
    await until(() => costs(checkpoints).at(-1) === 220_000n);
    finish(60);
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
  const text = (await running.ask()).text();
  await until(() => running.checkpoints.length > 0);
  stored = false;
  expect(await text).toContain("billing_unavailable");
  expect(running.charges).toHaveLength(1);

  const beforeRefusedCheckpoints = running.checkpoints.length;
  const refused = await (await running.ask()).text();
  expect(refused).toContain("billing_unavailable");
  expect((refused.match(/Hello/g) ?? []).length).toBeLessThanOrEqual(30);
  expect(running.checkpoints.length).toBe(beforeRefusedCheckpoints + 3);
  expect(running.charges).toHaveLength(2);
  expect((await running.org()).holdsCount).toBe(0);
});

const fiftyTokenHello = chunk(`Hello ${"word ".repeat(30)}`, 50);
test.each([
  { name: "stops when the balance cannot cover it", spare: 100_000n, stops: true },
  {
    name: "continues when current cost fits but the growth buffer does not",
    spare: 300_000n,
    stops: false,
  },
  { name: "goes on when the balance covers it", spare: 1_000_000n, stops: false },
])("a stream that costs more than its hold $name", async ({ spare, stops }) => {
  const { ask, charges, checkpoints, org, organizationId, quotaGuard, finish } =
    controlled(fiftyTokenHello);
  const taken = await holdAllExcept(quotaGuard, organizationId, spare);
  const response = await ask({ stream: true, max_tokens: 5 });
  expect(response.status).toBe(200);
  const text = response.text();
  if (!stops) {
    await until(() => checkpoints.length >= 2);
    expect((await org()).reservedAtoms - taken).toBeGreaterThanOrEqual(220_000n);
  }
  try {
    finish(60);
  } catch {}
  expect(await text).toContain("Hello");
  expect(await text).toContain(stops ? "insufficient_balance" : "[DONE]");
  expect(costs(charges)).toEqual([stops ? 220_000n : 260_000n]);
});

test.each(["checkpoint", "unavailable", "missing", "stale"])(
  "an uncovered stream must stop on billing failure (%s)",
  async (kind) => {
    const { ask, quotaGuard, charges, org, checkpoints, finish } = controlled(fiftyTokenHello, {
      stored: () => {
        if (kind === "checkpoint") throw new Error("checkpoint rejected");
        return true;
      },
    });
    if (kind !== "checkpoint")
      quotaGuard.topUpHold = async () => {
        if (kind === "unavailable") throw new Error("Redis unavailable");
        return { status: "REJECT", reason: kind === "missing" ? "HOLD_NOT_FOUND" : "STALE_EXPIRY" };
      };
    const text = (await ask({ stream: true, max_tokens: 5 })).text();
    await until(() => checkpoints.length > 0);
    try {
      finish(60);
    } catch {}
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
    streamOf(async (controller) => {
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
              { index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        ),
      );
      controller.close();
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
  const { ask, charges, org } = controlled(chunk("a", 5), {
    moderationUrl: `http://127.0.0.1:${review.port}/`,
  });
  setTimeout(() => client.abort(), 40);
  const response = await ask({ stream: true }, { signal: client.signal });
  await response.text().catch(() => undefined);
  await until(() => charges.length === 1);
  expect(costs(charges)).toEqual([40_000n]);
  expect((await org()).holdsCount).toBe(0);
});

test("symptom: speech generated before the client left was not billed", async () => {
  const client = new AbortController();
  const { ask, charges, org } = controlled(
    encode('data: {"type":"speech.audio.delta","audio":"aa"}\n\n'),
    { modelPublicId: "tts-1" },
  );
  setTimeout(() => client.abort(), 40);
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

test("symptom: stalled first checkpoint shrinks hold below output already delivered via input slack", async () => {
  const gate = stallOn((item) => item.outputTokens === 5n);
  const { ask, charges, org, quotaGuard, send, finish } = controlled(chunk("f1", 5, null, 1_000), {
    renewMs: 60_000,
    stored: gate.stored,
  });
  const shrinkTargets = spyShrinks(quotaGuard);
  await withReader(
    ask({ stream: true, max_tokens: 250, messages: slackMessages }),
    async (reader) => {
      expect(await readNext(reader)).toContain("f1");
      await gate.entered;
      send(chunk(`f2 ${"a".repeat(320)}`, 500, null, 1_000));
      expect(await readNext(reader)).toContain("f2");
      gate.release();
      await until(() => shrinkTargets.length === 1);
      expect(shrinkTargets[0]!).toBeGreaterThanOrEqual(4_000_000n);
      expect((await org()).reservedAtoms).toBeGreaterThanOrEqual(4_000_000n);
      finish(500, 1_000);
      expect(await drainText(reader)).toContain("[DONE]");
      expect(costs(charges)).toEqual([4_000_000n]);
      expect((await org()).holdsCount).toBe(0);
    },
  );
});

test("symptom: frames exceeding targetAtoms delivered while shrinkHold RPC is in flight bypass funding check", async () => {
  const shrinkEntered = Promise.withResolvers<void>();
  const shrinkRelease = Promise.withResolvers<void>();
  cleanups.push(() => shrinkRelease.resolve());
  const { ask, charges, org, quotaGuard, send } = controlled(chunk("frame-one", 5, null, 1_000), {
    renewMs: 60_000,
  });
  const origShrink = quotaGuard.shrinkHold.bind(quotaGuard);
  quotaGuard.shrinkHold = async (orgId, requestId, targetAtoms) => {
    shrinkEntered.resolve();
    await shrinkRelease.promise;
    const held = await origShrink(orgId, requestId, targetAtoms);
    await holdAllExcept(quotaGuard, orgId, 0n);
    return held;
  };
  await withReader(
    ask({ stream: true, max_tokens: 100, messages: slackMessages }),
    async (reader) => {
      expect(await readNext(reader)).toContain("frame-one");
      await shrinkEntered.promise;
      send(chunk(`frame-two ${"word ".repeat(260)}`, 500, null, 1_000));
      let deliveredWhileShrinking = false;
      const blockedRead = reader.read().then((res) => ((deliveredWhileShrinking = true), res));
      await Bun.sleep(25);
      expect(deliveredWhileShrinking).toBe(false);
      shrinkRelease.resolve();
      const tail = decode((await blockedRead).value);
      expect(tail).not.toContain("frame-two");
      expect(tail).toContain("insufficient_balance");
      expect((await reader.read()).done).toBe(true);
      expect(costs(charges)).toEqual([4_000_000n]);
      expect((await org()).holdsCount).toBe(1);
    },
  );
});

test("symptom: stalled first checkpoint shrinks segmented hold after second segment was delivered", async () => {
  const gate = stallOn((item) => item.outputTokens === 5n);
  const { ask, checkpoints, charges, org, quotaGuard, send, finish } = controlled(
    chunk("f1", 5, null, 1_000),
    { modelPublicId: "gpt-4.1", renewMs: 60_000, stored: gate.stored },
  );
  const shrinkTargets = spyShrinks(quotaGuard);
  await withReader(ask({ stream: true, messages: slackMessages }), async (reader) => {
    expect(await readNext(reader)).toContain("f1");
    await gate.entered;
    const initialReserved = (await org()).reservedAtoms;
    const secondSegment = "7".repeat(1_200);
    send(chunk(secondSegment, 1_200, null, 1_000));
    expect(await readNext(reader)).toContain(secondSegment);
    gate.release();
    await until(() => checkpoints.length === 2);
    expect(shrinkTargets).toEqual([]);
    expect((await org()).reservedAtoms).toBeGreaterThanOrEqual(initialReserved);
    finish(1_200, 1_000);
    expect(await drainText(reader)).toContain("[DONE]");
    expect(costs(charges)).toEqual([6_800_000n]);
    expect((await org()).holdsCount).toBe(0);
  });
});

test("short streams (<100ms) skip intermediate checkpoints while long streams (>=100ms) write checkpoints after 100ms with latest-wins coalescing", async () => {
  for (const longStream of [false, true]) {
    const run = controlled(chunk("f1", 5), { renewMs: 60_000 });
    await withReader(run.ask({ stream: true, max_tokens: 300 }), async (reader) => {
      expect(await readNext(reader)).toContain("f1");
      for (const [label, tokens] of [
        ["f2", 15],
        ["f3", 30],
      ] as const) {
        run.send(chunk(label, tokens));
        expect(await readNext(reader)).toContain(label);
      }
      if (longStream) {
        await Bun.sleep(15);
        expect(outputs(run.checkpoints)).toEqual([]);
        await until(() => run.checkpoints.length === 1);
        expect(outputs(run.checkpoints)).toEqual([30n]);
        for (const [label, tokens] of [
          ["f4", 45],
          ["f5", 60],
        ] as const) {
          run.send(chunk(label, tokens));
          expect(await readNext(reader)).toContain(label);
        }
        await Bun.sleep(15);
        expect(outputs(run.checkpoints)).toEqual([30n]);
        await until(() => run.checkpoints.length === 2);
      }
      run.finish(longStream ? 60 : 30);
      expect(await drainText(reader)).toContain("[DONE]");
      expect(outputs(run.checkpoints)).toEqual(longStream ? [30n, 60n] : []);
      expect(costs(run.charges)).toEqual([longStream ? 260_000n : 140_000n]);
      expect((await run.org()).holdsCount).toBe(0);
    });
  }
});
