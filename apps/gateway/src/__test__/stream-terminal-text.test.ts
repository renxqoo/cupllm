import { expect, test } from "bun:test";
import type { SettlementItem } from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

const metadata = {
  id: "chatcmpl-final",
  object: "chat.completion.chunk",
  created: 1735689600,
  model: "upstream-model",
};
const event = (body: object) => `data: ${JSON.stringify({ ...metadata, ...body })}\n\n`;
const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
const done = "data: [DONE]\n\n";
const trailer = event({ choices: [], usage }) + done;
const exposed = { ...metadata, model: "gpt-4o" };

function packets(text: string) {
  const frames = text.split("\n\n");
  expect(frames.pop()).toBe("");
  return frames.map((frame) => {
    expect(frame).toStartWith("data: ");
    return frame === "data: [DONE]" ? "[DONE]" : JSON.parse(frame.slice(6));
  });
}

async function deliver(
  parts: Uint8Array[],
  options: {
    strict?: boolean;
    review?: boolean;
    reject?: boolean;
    includeUsage?: boolean;
    limited?: boolean;
    pause?: "opening" | "continuing";
  } = {},
) {
  const fx = makeGatewayUnitFixture({
    upstreamBaseUrl: "https://upstream.example/v1",
    conversionMode: options.strict ? "strict" : "compat",
    piiMode: options.review ? "block" : "off",
  });
  try {
    if (options.limited) {
      const organizationId = fx.apiKeyRecord.organizationId;
      const available = (await fx.quotaGuard.inspectOrgState(organizationId))!.availAtoms;
      const result = await fx.quotaGuard.reserve({
        organizationId,
        requestId: fastUuidV7(),
        maxEstAtoms: available - 100_000n,
      });
      expect(result.status).toBe("OK");
    }
    let text = "";
    let before = "";
    const charges: SettlementItem[] = [];
    const stored = Promise.withResolvers<SettlementItem>();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
    const response = await proxyInferenceRequest({
      deps: {
        ...fx.deps,
        transport: {
          ...fx.deps.transport,
          tryPrepareDispatchSync: () => null,
          async fetchFast() {
            return {
              fast: false,
              response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
            };
          },
        },
        settlementBatcher: {
          ...fx.deps.settlementBatcher,
          ...(options.pause && {
            checkpoint: async (item: SettlementItem) => {
              stored.resolve(item);
              return true;
            },
          }),
          async submit(item) {
            before = text;
            charges.push(item);
            if (options.reject) throw new Error("Settlement rejected");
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
          max_tokens: 10,
          stream_options: { include_usage: options.includeUsage ?? true },
        }),
      }),
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    if (options.pause === "opening") {
      text += decoder.decode((await reader.read()).value);
      expect(packets(text)).toMatchObject([
        { choices: [{ delta: { content: "B" }, finish_reason: null }] },
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(charges).toHaveLength(1);
    } else if (options.pause === "continuing") {
      text += decoder.decode((await reader.read()).value);
      expect(text).toContain('"content":"A"');
      const prefix = await stored.promise;
      text += decoder.decode((await reader.read()).value);
      expect(text).toContain('"content":"B"');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(charges).toHaveLength(1);
      expect(charges[0]!.id).toBe(prefix.id);
    }
    for (let next = await reader.read(); !next.done; next = await reader.read())
      text += decoder.decode(next.value, { stream: true });
    expect(charges).toHaveLength(1);
    return { text, before, charge: charges[0]! };
  } finally {
    fx.close();
  }
}

test("property: a lone stop delta delivers only text before settlement across every byte split", async () => {
  const delta = { role: "assistant", content: '答🪶"\n' };
  const wire = Buffer.from(
    event({ choices: [{ index: 0, delta, finish_reason: "stop" }] }) + trailer,
  );
  const first = { ...exposed, choices: [{ index: 0, delta, finish_reason: null }] };
  const stop = { ...exposed, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
  const tail = { ...exposed, choices: [], usage };
  for (let cut = 1; cut <= wire.length; cut++) {
    const parts = cut === wire.length ? [wire] : [wire.subarray(0, cut), wire.subarray(cut)];
    const { text, before, charge } = await deliver(parts);
    expect(packets(before), `cut=${cut}`).toEqual([first]);
    expect(packets(text), `cut=${cut}`).toEqual([first, stop, tail, "[DONE]"]);
    expect(charge).toMatchObject({
      inputTokens: 12n,
      outputTokens: 8n,
      customerCostAtoms: 56_000n,
    });
  }
});

test("property: failed settlement leaves funded text once but no stop, usage or sentinel", async () => {
  for (const content of ["h", " ", "🌱"]) {
    const choice = { index: 0, delta: { content }, finish_reason: "stop" };
    const wire = Buffer.from(event({ choices: [choice] }) + trailer);
    const { before, text } = await deliver([wire], { reject: true, includeUsage: false });
    expect(packets(before)).toEqual([
      { ...exposed, choices: [{ ...choice, finish_reason: null }] },
    ]);
    expect(text).toStartWith(before);
    expect(text.slice(before.length)).toContain("billing_unavailable");
    expect(text.slice(before.length)).not.toContain("content");
    expect(text).not.toContain('"stop"');
    expect(text).not.toContain("usage");
    expect(text).not.toContain("[DONE]");
  }
});

test("property: strict, reviewed, signed, metered or non-stop deltas stay atomic", async () => {
  const delta = { content: "last" };
  const choice = { index: 0, delta, finish_reason: "stop" };
  const frame = { choices: [choice] };
  for (const [payload, options] of [
    [frame, { strict: true }],
    [frame, { review: true }],
    [{ ...frame, usage }, {}],
    [{ ...frame, usage }, { includeUsage: false }],
    [{ ...frame, signature: "opaque" }, {}],
    [{ choices: [{ ...choice, delta: { ...delta, signature: "opaque" } }] }, {}],
    [{ choices: [{ ...choice, logprobs: { content: [] } }] }, {}],
    [
      {
        choices: [
          {
            ...choice,
            delta: {
              ...delta,
              tool_calls: [
                {
                  index: 0,
                  id: "call_a",
                  type: "function",
                  function: { name: "lookup", arguments: "{}" },
                },
              ],
            },
          },
        ],
      },
      {},
    ],
    [{ choices: [{ ...choice, finish_reason: "length" }] }, {}],
    [{ choices: [{ ...choice, finish_reason: "content_filter" }] }, {}],
  ] as const) {
    const { before, text } = await deliver([Buffer.from(event(payload) + trailer)], options);
    expect(before, JSON.stringify(payload)).toBe("");
    expect(text.match(/"last"/g)).toEqual(['"last"']);
    expect(text).toEndWith(done);
  }
});

test("property: synthesized usage keeps the terminal delta identity when no trailer arrived", async () => {
  for (const content of ["x", "🪶"]) {
    const frame = { choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] };
    const { text, charge } = await deliver([Buffer.from(event(frame) + done)]);
    expect(packets(text).at(-2)).toMatchObject({
      ...exposed,
      choices: [],
      usage: {
        prompt_tokens: Number(charge.inputTokens),
        completion_tokens: Number(charge.outputTokens),
      },
    });
  }
});

test("symptom: a separate usage trailer let an unfunded over-limit stop delta reach the client", async () => {
  for (const count of [80, 100]) {
    const content = "word ".repeat(count);
    const frame = { choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] };
    const meter = {
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 110 },
    };
    const leading = event({
      choices: [{ index: 0, delta: { content: "A" }, finish_reason: null }],
    });
    for (const [mode, pieces] of Object.entries({
      combined: [event(frame) + event(meter) + done],
      separate: [event(frame), event(meter) + done],
      sentinel: [event(frame), event(meter), done],
      noSentinel: [event(frame), event(meter)],
      unterminated: [event(frame), event(meter).trimEnd()],
      midstream: [leading, event(frame), event(meter) + done],
    })) {
      const label = `${mode}, count=${count}`;
      const parts = pieces.map((part) => Buffer.from(part));
      const funded = await deliver(parts);
      expect(funded.before, label).toContain(content);
      expect(funded.text, label).toEndWith(done);
      const { text, before, charge } = await deliver(parts, { limited: true });
      expect(before, label).not.toContain(content);
      expect(text, label).not.toContain(content);
      expect(text, label).not.toContain("[DONE]");
      expect(text, label).toContain("insufficient_balance");
      expect(charge, label).toMatchObject({
        errorCode: "insufficient_balance",
        inputTokens: 10n,
        outputTokens: 100n,
        customerCostAtoms: 420_000n,
      });
    }
  }
});

test("over-limit stop text without final output counts waits for settlement", async () => {
  const content = "word ".repeat(80);
  const frame = { choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] };
  const parts = [Buffer.from(event(frame)), Buffer.from(done)];
  const funded = await deliver(parts);
  expect(funded.before).toBe("");
  expect(packets(funded.text)).toMatchObject([
    { choices: [{ delta: { content }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { completion_tokens: 10 } },
    "[DONE]",
  ]);
  const rejected = await deliver(parts, { reject: true });
  expect(rejected.text).toContain("billing_unavailable");
  expect(rejected.text).not.toContain(content);
  expect(rejected.text).not.toContain("[DONE]");
});

test("property: coalesced final text follows earlier deltas before the single stop", async () => {
  const leading = { index: 0, delta: { role: "assistant", content: "A" }, finish_reason: null };
  const final = { index: 0, delta: { content: "B" }, finish_reason: "stop" };
  const pieces = [event({ choices: [leading] }), event({ choices: [final] }), trailer];
  for (const parts of [[pieces.join("")], pieces]) {
    const { before, text, charge } = await deliver(parts.map((part) => Buffer.from(part)));
    expect(packets(before)).toEqual([
      { ...exposed, choices: [leading] },
      { ...exposed, choices: [{ ...final, finish_reason: null }] },
    ]);
    expect(packets(text.slice(before.length))).toEqual([
      { ...exposed, choices: [{ ...final, delta: {} }] },
      { ...exposed, choices: [], usage },
      "[DONE]",
    ]);
    expect(charge.customerCostAtoms).toBe(56_000n);
  }
});

test.each([true, false])(
  "property: final settlement starts before a paused reader resumes after covered terminal text (rejected=%p)",
  async (reject) => {
    const leading = event({
      choices: [{ index: 0, delta: { content: "A" }, finish_reason: null }],
    });
    for (const tokens of [6, 8, 10]) {
      const end =
        event({ choices: [{ index: 0, delta: { content: "B" }, finish_reason: "stop" }] }) +
        event({
          choices: [],
          usage: { prompt_tokens: 12, completion_tokens: tokens, total_tokens: 12 + tokens },
        }) +
        done;
      for (const pause of ["opening", "continuing"] as const) {
        const parts = pause === "opening" ? [end] : [leading, end];
        const { text, before, charge } = await deliver(
          parts.map((part) => Buffer.from(part)),
          { pause, reject },
        );
        expect(before).toContain('"content":"B"');
        expect(charge).toMatchObject({
          outputTokens: BigInt(tokens),
          customerCostAtoms: 24_000n + 4_000n * BigInt(tokens),
        });
        if (reject) {
          expect(text).toContain("billing_unavailable");
          expect(text).not.toContain('"finish_reason":"stop"');
          expect(text).not.toContain("[DONE]");
        } else {
          expect(text).toEndWith(done);
        }
      }
    }
  },
);
