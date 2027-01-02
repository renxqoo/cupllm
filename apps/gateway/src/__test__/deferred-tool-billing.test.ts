import { expect, spyOn, test } from "bun:test";
import type { SettlementItem } from "@gateway/billing";
import type { FastUpstreamResult } from "@gateway/contracts";
import { frame } from "../../../../tests/support/provider-stream.ts";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

const args = '{"key":"12345678"}';
const tool = { name: "read", parameters: { type: "object" } };
const targets = {
  messages: {
    stream: true,
    max_tokens: 1024,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: tool.name, input_schema: tool.parameters }],
  },
  responses: {
    input: "hi",
    store: false,
    stream: true,
    tools: [{ type: "function", ...tool }],
  },
  gemini: {
    generationConfig: { candidateCount: 2 },
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    tools: [{ functionDeclarations: [tool] }],
  },
};
const contentType = "text/event-stream";
const headers = { "content-type": contentType };
const done = "data: [DONE]\n\n";
const call = (part: string, index = 0) => ({
  index,
  delta: {
    tool_calls: [
      { index: 0, id: "c" + index, type: "function", function: { name: "read", arguments: part } },
    ],
  },
});

async function ask(target: keyof typeof targets, result: FastUpstreamResult) {
  const fx = makeGatewayUnitFixture({
    preset: "deepseek",
    upstreamBaseUrl: "http://127.0.0.1:1/v1",
  });
  const settled: SettlementItem[] = [];
  try {
    const gemini = target === "gemini";
    const path = gemini ? "/v1beta/models/gpt-4o:streamGenerateContent?alt=sse" : "/v1/" + target;
    const response = await proxyInferenceRequest({
      deps: {
        ...fx.deps,
        config: { ...fx.deps.config, firstContentTimeoutMs: 500, streamIdleTimeoutMs: 1000 },
        transport: {
          ...fx.deps.transport,
          tryPrepareDispatchSync: () => null,
          fetchFast: async () => result,
        },
        settlementBatcher: {
          ...fx.deps.settlementBatcher,
          submit: async (item) => {
            settled.push(item);
            return fx.deps.settlementBatcher.submit(item);
          },
        },
      },
      operation: target,
      streamFromPath: gemini,
      request: new Request("http://gw.local" + path, {
        method: "POST",
        headers: { authorization: "Bearer " + TEST_RAW_KEY, "content-type": "application/json" },
        body: JSON.stringify({ model: fx.model.publicId, ...targets[target] }),
      }),
    });
    const wire = await response.text();
    const frames = wire
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)));
    return { status: response.status, wire, frames, settled };
  } finally {
    fx.close();
  }
}

for (const target of ["messages", "responses"] as const)
  for (const fast of [true, false])
    test.each([
      ["", undefined, 6],
      ["hello", undefined, 7],
      ["hello", 19, 19],
    ] as const)(
      `property: deferred tools were missing from ${target} usage and charges (fast=${fast}, prefix=%j, reported=%s)`,
      async (prefix, reported, expected) => {
        const body = Buffer.from(
          (prefix ? frame({ choices: [{ index: 0, delta: { content: prefix } }] }).wire : "") +
            frame({ choices: [call(args)] }).wire +
            frame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }).wire +
            frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: reported } }).wire +
            done,
        );
        const { status, wire, frames, settled } = await ask(
          target,
          fast
            ? { fast, body, status: 200, contentType, headers }
            : { fast, response: new Response(body, { headers }) },
        );
        expect(status, wire).toBe(200);
        const delta = frames.find(
          (f) => f.type === "message_delta" || f.type === "response.completed",
        );
        const parts = frames.filter(
          (f) =>
            f.type === "response.function_call_arguments.delta" ||
            f.delta?.type === "input_json_delta",
        );
        expect(parts.map((f) => f.delta.partial_json ?? f.delta)).toEqual([args]);
        expect((delta.response ?? delta).usage.output_tokens).toBe(expected);
        expect(settled).toMatchObject([
          {
            inputTokens: 10n,
            outputTokens: BigInt(expected),
            customerCostAtoms: 20_000n + 4_000n * BigInt(expected),
          },
        ]);
      },
    );

test("Gemini client usage and settlement include the final candidate's deferred tool", async () => {
  const body = Buffer.from(
    frame({
      choices: [0, 1].map((index) => ({
        ...call('{"n":1}', index),
        finish_reason: "tool_calls",
      })),
    }).wire + done,
  );
  const { status, wire, frames, settled } = await ask("gemini", {
    fast: true,
    body,
    status: 200,
    contentType,
    headers,
  });
  expect(status, wire).toBe(200);
  expect(frames.flatMap((f) => f.candidates[0].content.parts)).toMatchObject([
    { functionCall: { id: "c0", args: { n: 1 } } },
    { functionCall: { id: "c1", args: { n: 1 } } },
  ]);
  expect(frames.filter((f) => f.usageMetadata)).toMatchObject([
    { usageMetadata: { candidatesTokenCount: 6 } },
  ]);
  expect(settled).toMatchObject([{ outputTokens: 6n }]);
});

test.each([true, false])(
  "property: a buffered tool fragment starts the idle deadline, an SSE comment does not (tool=%s)",
  async (started) => {
    let now = 10_000;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      const body = new ReadableStream<Uint8Array>(
        {
          pull(c) {
            if (now === 10_000) {
              now += 20;
              c.enqueue(
                Buffer.from(
                  started ? frame({ choices: [call(args.slice(0, 7))] }).wire : ": heartbeat\n\n",
                ),
              );
            } else {
              now += 880;
              const next = {
                index: 0,
                delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(7) } }] },
              };
              c.enqueue(
                Buffer.from(
                  frame({
                    choices: [{ ...(started ? next : call(args)), finish_reason: "tool_calls" }],
                  }).wire + done,
                ),
              );
              c.close();
            }
          },
        },
        { highWaterMark: 0 },
      );
      const { status, wire, frames, settled } = await ask("messages", {
        fast: false,
        response: new Response(body, { headers }),
      });
      if (!started) {
        expect(JSON.parse(wire).error.code).toBe("first_content_timeout");
        return;
      }
      expect(status, wire).toBe(200);
      expect(frames.find((f) => f.delta?.type === "input_json_delta")?.delta.partial_json).toBe(
        args,
      );
      expect(settled).toMatchObject([{ ttftMs: 20, latencyMs: 900, outputTokens: 6n }]);
    } finally {
      clock.mockRestore();
    }
  },
);
