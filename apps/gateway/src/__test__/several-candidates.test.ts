import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { SettlementBatcher, SettlementItem } from "@gateway/billing";
import type { Operation } from "@gateway/ai/values";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

type Json = Record<string, unknown>;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function serve(reply: (body: Json) => Response) {
  const received: Json[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Json;
      received.push(body);
      return reply(body);
    },
  });
  cleanups.push(() => void server.stop(true));
  return { received, url: `http://127.0.0.1:${server.port}` };
}

function setup(
  preset: "openai" | "gemini" | "anthropic",
  reply: (body: Json) => Response,
  options: Partial<Parameters<typeof makeGatewayUnitFixture>[0]> = {},
) {
  const upstream = serve(reply);
  const settled: SettlementItem[] = [];
  const batcher: SettlementBatcher = {
    submit: async (item) => {
      settled.push(item);
      await fixture.quotaGuard.releaseHold(item.organizationId, item.requestId);
      return {
        requestId: item.requestId,
        chargeId: "01960000-0000-7000-8000-000000000099",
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
  };
  const fixture = makeGatewayUnitFixture({
    batcher,
    preset,
    upstreamBaseUrl: upstream.url,
    ...options,
  });
  cleanups.push(fixture.close);
  const reserve = spyOn(fixture.quotaGuard, "reserve");
  const send = (operation: Operation, path: string, body: Json) =>
    proxyInferenceRequest({
      deps: fixture.deps,
      operation,
      request: new Request(`http://gw.local${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model: fixture.model.publicId, ...body }),
      }),
    });
  return { received: upstream.received, settled, send, reserve };
}

const messages = [{ role: "user", content: "hi" }];
const usage = { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 };
const chatAnswer = (...texts: string[]) =>
  Response.json({
    id: "c1",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: texts.map((content, index) => ({
      index,
      message: { role: "assistant", content },
      finish_reason: "stop",
    })),
    usage,
  });
const sse = (events: readonly (Json | "[DONE]")[]) =>
  new Response(
    events
      .map((event) => `data: ${event === "[DONE]" ? event : JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
const chatStream = (...texts: string[]) =>
  sse([
    ...texts.flatMap((text, index) =>
      [...text].map((content) => ({ id: "c", choices: [{ index, delta: { content } }] })),
    ),
    ...texts.map((_, index) => ({
      id: "c",
      choices: [{ index, delta: {}, finish_reason: "stop" }],
    })),
    { id: "c", choices: [], usage },
    "[DONE]",
  ]);

function streamedText(wire: string, index: number): string {
  return wire
    .split("\n\n")
    .filter((line) => line.startsWith("data: {"))
    .flatMap((line) => JSON.parse(line.slice(6)).choices)
    .filter((choice) => choice.index === index)
    .map((choice) => choice.delta.content ?? "")
    .join("");
}

const chatPath = "/v1/chat/completions";

describe("billing for several candidates", () => {
  for (const stream of [false, true])
    test.each([2, 3, 5])(
      `property: native requests for %i answers reserve each output and settle the reported total once (stream=${stream})`,
      async (n) => {
        const fx = setup("openai", (body) =>
          (body.stream ? chatStream : chatAnswer)(
            ...Array.from({ length: Number(body.n ?? 1) }, (_, i) => String(i)),
          ),
        );
        const control = await fx.send("chat", chatPath, { messages, max_tokens: 100 });
        expect((await control.json()).choices).toHaveLength(1);
        const response = await fx.send("chat", chatPath, { messages, max_tokens: 100, n, stream });
        if (stream) {
          const text = await response.text();
          expect(text.match(/data: \[DONE\]/g)).toHaveLength(1);
          for (let i = 0; i < n; i++) expect(streamedText(text, i)).toBe(String(i));
        } else {
          expect((await response.json()).choices).toHaveLength(n);
        }
        const [one, many] = fx.reserve.mock.calls.map(([request]) => request);
        const extra = BigInt(n - 1) * 100n;
        expect(many!.maxEstAtoms - one!.maxEstAtoms).toBe(extra * 4000n);
        expect(BigInt(many!.estTokens ?? 0) - BigInt(one!.estTokens ?? 0)).toBe(extra);
        expect(fx.received[1]).toMatchObject({ n, max_tokens: 100 });
        expect(fx.settled).toHaveLength(2);
        for (const item of fx.settled)
          expect(item).toMatchObject({
            inputTokens: 5n,
            outputTokens: 9n,
            customerCostAtoms: 46_000n,
            supplierCostUsdAtoms: 23_000n,
          });
      },
    );

  test("candidates without a token limit are not refused by the per-answer price ceiling", async () => {
    const fx = setup("openai", () => chatAnswer("a", "b"));
    expect((await fx.send("chat", chatPath, { messages, n: 2 })).status).toBe(200);
    const [held] = fx.reserve.mock.calls.map(([request]) => request);
    expect(held!.maxEstAtoms).toBeGreaterThanOrEqual(2n * 4096n * 4000n);
  });

  test("a route that cannot return several candidates hands over to one that can", async () => {
    const backup = serve(() =>
      Response.json({
        candidates: ["one", "two"].map((text, index) => ({
          index,
          content: { role: "model", parts: [{ text }] },
          finishReason: "STOP",
        })),
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 9, totalTokenCount: 14 },
      }),
    );
    const fx = setup("anthropic", () => Response.json({}), {
      secondPreset: "gemini",
      secondUpstreamBaseUrl: backup.url,
    });
    const response = await fx.send("chat", chatPath, { messages, n: 2 });
    expect(await response.json()).toMatchObject({
      choices: [{ message: { content: "one" } }, { message: { content: "two" } }],
    });
    expect(fx.received).toHaveLength(0);
    expect(backup.received[0]).toMatchObject({ generationConfig: { candidateCount: 2 } });
    expect(fx.settled[0]).toMatchObject({ outputTokens: 9n });
  });
});

describe("requests whose cost cannot be bounded", () => {
  const contents = [{ role: "user", parts: [{ text: "hi" }] }];
  const compaction = { edits: [{ type: "compact_20260112" }] };
  test.each([
    ["openai", "responses", { input: "hi" }, { prompt: { id: "p" } }],
    ["anthropic", "messages", { messages, max_tokens: 9 }, { container: "c1" }],
    ["anthropic", "messages", { messages, max_tokens: 9 }, { context_management: compaction }],
    ["gemini", "gemini", { contents }, { cachedContent: "cachedContents/1" }],
    ["openai", "completions", { prompt: "hi" }, { prompt: ["a", "b"] }],
    ["openai", "chat", { messages }, { n: 129 }],
  ] as const)(
    "symptom: a native %s %s route forwards an unbounded option (%j + %j)",
    async (preset, operation, body, option) => {
      const fx = setup(preset, () => Response.json({ error: { message: "reached" } }));
      await fx.send(operation, "/v1/x", body);
      expect(fx.received).toHaveLength(1);
      const status = await fx.send(operation, "/v1/x", { ...body, ...option }).then(
        (response) => response.status,
        (error) => (error as { status: number }).status,
      );
      expect(status).toBe("n" in option ? 400 : 422);
      expect(fx.received).toHaveLength(1);
      expect(fx.reserve).toHaveBeenCalledTimes(1);
    },
  );
});

describe("content review of several candidates", () => {
  const email = "contact jane.doe@example.com now";

  for (const stream of [false, true])
    test(`personal data is redacted in every ${stream ? "streamed" : "unary"} candidate`, async () => {
      const texts = ["clean answer", email, email] as const;
      const fx = setup("openai", () => (stream ? chatStream(...texts) : chatAnswer(...texts)), {
        piiMode: "redact",
      });
      const response = await fx.send("chat", chatPath, { messages, n: 3, stream });
      expect(response.status).toBe(200);
      const wire = await response.text();
      const read = (index: number) =>
        stream ? streamedText(wire, index) : JSON.parse(wire).choices[index].message.content;
      expect(wire).not.toContain("jane.doe");
      expect(read(0)).toBe("clean answer");
      for (const index of [1, 2]) {
        expect(read(index)).toStartWith("contact ");
        expect(read(index)).toEndWith(" now");
      }
      if (stream) expect(wire.match(/\[DONE\]/g)).toHaveLength(1);
    });

  test("streamed text completions are reviewed per candidate and end once", async () => {
    const choice = (index: number, text: string, finish_reason: string | null = null) => ({
      id: "c",
      choices: [{ index, text, finish_reason }],
    });
    const fx = setup(
      "openai",
      () =>
        sse([
          choice(0, "clean "),
          choice(1, email),
          choice(0, "answer"),
          choice(0, "", "stop"),
          choice(1, "", "stop"),
          { id: "c", choices: [], usage },
          "[DONE]",
        ]),
      { piiMode: "redact", operationCap: ["chat", "completions"] },
    );
    const response = await fx.send("completions", "/v1/completions", {
      prompt: "hi",
      n: 2,
      stream: true,
    });
    const wire = await response.text();
    const texts = wire
      .split("\n\n")
      .filter((line) => line.startsWith("data: {"))
      .flatMap((line) => JSON.parse(line.slice(6)).choices)
      .filter(({ index }) => index === 0)
      .map(({ text }) => text);
    expect(texts.join("")).toBe("clean answer");
    expect(wire).not.toContain("jane.doe");
    expect(wire.match(/\[DONE\]/g)).toHaveLength(1);
    expect(fx.settled[0]).toMatchObject({ outputTokens: 9n });
  });

  for (const stream of [false, true])
    test(`moderation sees each ${stream ? "streamed" : "unary"} candidate and one refusal blocks the answer`, async () => {
      const reviewed: string[] = [];
      const webhook = serve((body) => {
        if (body.stage === "response") reviewed.push(String(body.text));
        return Response.json(
          body.text === "bad" ? { action: "block", rule_code: "nope" } : { action: "allow" },
        );
      });
      let texts = ["good", "fine"];
      const fx = setup("openai", () => (stream ? chatStream(...texts) : chatAnswer(...texts)), {
        moderationUrl: webhook.url,
      });
      const accepted = await fx.send("chat", chatPath, { messages, n: 2, stream });
      expect(await accepted.text()).toContain(stream ? "[DONE]" : "fine");
      expect(reviewed.toSorted()).toEqual(["fine", "good"]);
      texts = ["good", "bad"];
      const refused = await fx.send("chat", chatPath, { messages, n: 2, stream });
      const wire = await refused.text();
      expect(wire).toContain("nope");
      expect(stream ? streamedText(wire, 0) : wire).not.toContain("good");
      expect(fx.settled).toHaveLength(2);
    });
});

test.each([1, 2, 4])(
  "symptom: a native Chat answer was lost because its index is outside the requested range of %i",
  async (n) => {
    let index = n - 1;
    const fx = setup("openai", () =>
      Response.json({
        choices: [
          { index, message: { role: "assistant", content: "answer" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }),
    );
    const send = () => fx.send("chat", chatPath, { messages, n });
    expect((await send()).status).toBe(200);
    index = n;
    const renumbered = await send();
    expect(renumbered.status).toBe(200);
    expect((await renumbered.json()).choices).toMatchObject([
      { index: 0, message: { content: "answer" } },
    ]);
    expect(fx.settled).toHaveLength(2);
  },
);
