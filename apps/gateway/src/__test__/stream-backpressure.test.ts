import { afterEach, expect, spyOn, test } from "bun:test";
import type { SettlementItem } from "@gateway/billing";
import { frame } from "../../../../tests/support/provider-stream.ts";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
const encode = (text: string) => new TextEncoder().encode(text);
const DONE = encode("data: [DONE]\n\n");

function chunk(content: string, tokens: number, finish: string | null = null) {
  return encode(
    frame({
      id: "cmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "gpt-4o",
      choices: [{ index: 0, delta: { content }, finish_reason: finish }],
      usage: { prompt_tokens: 10, completion_tokens: tokens, total_tokens: tokens + 10 },
    }).wire,
  );
}

function dispatch(
  operation: "chat" | "speech",
  source: UnderlyingDefaultSource<Uint8Array>,
  options: { maxBodyBytes?: number; signal?: AbortSignal },
) {
  const speech = operation === "speech";
  const fx = makeGatewayUnitFixture({
    upstreamBaseUrl: "https://upstream.example/v1",
    modelPublicId: speech ? "tts-1" : "gpt-4o",
    ...(options.maxBodyBytes && { maxBodyBytes: options.maxBodyBytes }),
  });
  cleanup.push(fx.close);
  const charges: SettlementItem[] = [];
  const upstream = new ReadableStream<Uint8Array>(source, { highWaterMark: 0 });
  const headers = { "content-type": "text/event-stream" };
  const pending = proxyInferenceRequest({
    deps: {
      ...fx.deps,
      config: { ...fx.deps.config, firstContentTimeoutMs: 500 },
      transport: {
        ...fx.deps.transport,
        tryPrepareDispatchSync: () => null,
        fetchFast: async () => ({ fast: false, response: new Response(upstream, { headers }) }),
      },
      settlementBatcher: {
        ...fx.deps.settlementBatcher,
        async submit(item) {
          charges.push(item);
          return fx.deps.settlementBatcher.submit(item);
        },
      },
    },
    operation,
    request: new Request("http://gw.local/v1/" + (speech ? "audio/speech" : "chat/completions"), {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: fx.model.publicId,
        ...(speech
          ? { input: "hello", voice: "alloy", stream_format: "sse" }
          : {
              messages: [{ role: "user", content: "hi" }],
              stream: true,
            }),
      }),
      ...(options.signal && { signal: options.signal }),
    }),
  });
  async function assertReleased() {
    for (let i = 0; i < 50 && fx.deps.lifecycle.size; i++) await Bun.sleep(1);
    expect(fx.deps.lifecycle.size).toBe(0);
    expect(upstream.locked).toBe(false);
    expect(fx.deps.metrics.renderPrometheus()).toContain("stg_gateway_active_streams 0");
    expect((await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount).toBe(
      0,
    );
  }
  return { pending, charges, assertReleased };
}

async function readChat(
  parts: Uint8Array[],
  options: { maxBodyBytes?: number; leaveAfterFirst?: "paused" | "draining" },
) {
  let index = 0;
  const { pending, charges, assertReleased } = dispatch(
    "chat",
    {
      pull(controller) {
        const part = parts[index++];
        if (part) controller.enqueue(part);
        else controller.close();
      },
    },
    options,
  );
  const response = await pending;
  let text: string;
  if (options.leaveAfterFirst) {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    try {
      text = decoder.decode((await reader.read()).value);
      if (options.leaveAfterFirst === "draining") {
        const cancelled = new Promise<void>((resolve, reject) => {
          setImmediate(() => reader.cancel().then(resolve, reject));
        });
        for (let r = await reader.read(); !r.done; r = await reader.read())
          text += decoder.decode(r.value);
        await cancelled;
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } finally {
      await reader.cancel();
    }
  } else {
    text = await response.text();
  }
  await assertReleased();
  expect(charges).toHaveLength(1);
  return { text, status: response.status, charge: charges[0]! };
}

test.each([1000, 1800])(
  "property: a legal %i character delta and its neighbors survive coalescing across the initial buffer limit",
  async (length) => {
    const head = "前".repeat(length);
    const tail = "后".repeat(900);
    const first = chunk(head, 900);
    const wire = Buffer.concat([first, chunk(tail, 1500), chunk("", 1500, "stop"), DONE]);
    for (const cut of [first.length, 4095, 4096, 4097, wire.length]) {
      const parts = cut === wire.length ? [wire] : [wire.subarray(0, cut), wire.subarray(cut)];
      const { text, charge, status } = await readChat(parts, { maxBodyBytes: 4096 });
      const label = "cut=" + cut;
      expect(status, label).toBe(200);
      expect(text.match(/前+|后+|\[DONE\]/g), label).toEqual([head, tail, "[DONE]"]);
      expect(charge.errorCode, label).toBeUndefined();
      expect(charge, label).toMatchObject({
        inputTokens: 10n,
        outputTokens: 1500n,
        customerCostAtoms: 6_020_000n,
      });
    }
  },
);

test.each([0, 1, 8192])(
  "property: disconnect before a queued tool call does not charge its arguments (split offset %i)",
  async (offset) => {
    const first = chunk("head", 5);
    const tool = { name: "read", arguments: JSON.stringify({ value: "x".repeat(128 * 1024) }) };
    const toolPacket = encode(
      frame({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, id: "c", type: "function", function: tool }] },
          },
        ],
      }).wire,
    );
    const wire = Buffer.concat([first, toolPacket, chunk("", 50, "tool_calls"), DONE]);
    const parts = offset
      ? [wire.subarray(0, first.length + offset), wire.subarray(first.length + offset)]
      : [wire];
    const { text, charge } = await readChat(parts, { leaveAfterFirst: "paused" });
    expect(text).toContain("head");
    expect(charge).toMatchObject({
      inputTokens: 10n,
      outputTokens: 5n,
      customerCostAtoms: 40_000n,
      errorCode: "client_aborted",
    });
  },
);

test.each(["delta", "terminal", "usage"] as const)(
  "property: a queued %s packet is not prefetched after the last client read",
  async (kind) => {
    const next =
      kind === "delta"
        ? chunk("unused", 17)
        : kind === "terminal"
          ? Buffer.concat([chunk("unused", 29, "stop"), DONE])
          : encode(
              frame({
                choices: [],
                usage: { prompt_tokens: 10, completion_tokens: 49, total_tokens: 59 },
              }).wire,
            );
    const { text, charge } = await readChat([chunk("head", 5), next], {
      leaveAfterFirst: "paused",
    });
    expect(text).toContain("head");
    expect(charge.outputTokens).toBe(5n);
    expect(charge.customerCostAtoms).toBe(40_000n);
    expect(charge.errorCode).toBe("client_aborted");
  },
);

test.each([16384, 65536, 2097152])(
  "property: cancellation gets a turn while draining a large comment in %i byte packets",
  async (size) => {
    const parts = [chunk("head", 5)];
    const padding = encode(": " + "x".repeat(2 * 1024 * 1024) + "\n\n");
    for (let offset = 0; offset < padding.length; offset += size)
      parts.push(padding.subarray(offset, offset + size));
    parts.push(chunk("late", 17, "stop"), DONE);
    const { text, charge } = await readChat(parts, { leaveAfterFirst: "draining" });
    expect(text).toContain("head");
    expect(text).not.toContain("late");
    expect(text).not.toContain("[DONE]");
    expect(charge).toMatchObject({
      outputTokens: 5n,
      customerCostAtoms: 40_000n,
      errorCode: "client_aborted",
    });
  },
);

test.each(["overflow", "disconnect"] as const)(
  "property: speech %s releases the request and hold even if upstream cancellation stalls",
  async (reason) => {
    const client = new AbortController();
    const cancelled = Promise.withResolvers<void>();
    const cleanupDone = Promise.withResolvers<void>();
    const { pending, charges, assertReleased } = dispatch(
      "speech",
      {
        pull(controller) {
          if (reason === "disconnect") client.abort();
          controller.enqueue(
            reason === "disconnect"
              ? encode('data: {"type":"speech.audio.delta","audio":"aa"}\n\n')
              : new Uint8Array(4097),
          );
        },
        cancel() {
          cancelled.resolve();
          return cleanupDone.promise;
        },
      },
      { maxBodyBytes: 4096, signal: client.signal },
    );
    try {
      await cancelled.promise;
      const result = await Promise.race([
        pending,
        new Promise<null>((resolve) => setImmediate(resolve, null)),
      ]);
      expect(result?.status).toBe(reason === "disconnect" ? 499 : 503);
      if (reason === "overflow")
        expect(await result!.json()).toMatchObject({ error: { code: "invalid_upstream" } });
      if (reason === "disconnect") {
        expect(charges).toMatchObject([{ status: "SETTLED", errorCode: "client_aborted" }]);
      } else {
        expect(charges).toEqual([]);
      }
      await assertReleased();
    } finally {
      cleanupDone.resolve();
      await pending;
    }
  },
);

test.each([4096, 4097])(
  "property: %i bytes of role-only prelude remain subject to the initial buffer limit",
  async (length) => {
    const prelude = (pad: string) =>
      encode(
        frame({
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-4o",
          choices: [{ index: 0, delta: { role: "assistant" } }],
          pad,
        }).wire,
      );
    const head = prelude("x".repeat(length - prelude("").byteLength));
    const { pending, charges, assertReleased } = dispatch(
      "chat",
      {
        start(controller) {
          controller.enqueue(Buffer.concat([head, chunk("paid", 5, "stop"), DONE]));
          controller.close();
        },
      },
      { maxBodyBytes: 4096 },
    );
    const response = await pending;
    if (length === 4096) {
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("paid");
      expect(charges).toMatchObject([{ outputTokens: 5n, customerCostAtoms: 40_000n }]);
    } else {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "stream_interrupted" } });
      expect(charges).toEqual([]);
    }
    await assertReleased();
  },
);

test.each([499, 500])(
  "property: buffered heartbeat bytes do not extend the first content deadline after %i ms",
  async (elapsed) => {
    const block = Buffer.concat([
      encode(": " + "x".repeat(1024 * 1024) + "\n\n"),
      chunk("answer", 5, "stop"),
      DONE,
    ]);
    let now = 10_000;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      const { pending, charges, assertReleased } = dispatch(
        "chat",
        {
          pull(controller) {
            setImmediate(() => {
              now += elapsed;
            });
            controller.enqueue(block);
            controller.close();
          },
        },
        {},
      );
      const response = await pending;
      if (elapsed < 500) {
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("answer");
        expect(charges).toMatchObject([{ outputTokens: 5n, customerCostAtoms: 40_000n }]);
      } else {
        expect(await response.json()).toMatchObject({ error: { code: "first_content_timeout" } });
        expect(charges).toEqual([]);
      }
      await assertReleased();
    } finally {
      clock.mockRestore();
    }
  },
);
