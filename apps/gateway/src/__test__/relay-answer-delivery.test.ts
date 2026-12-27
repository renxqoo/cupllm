import { afterEach, expect, test } from "bun:test";
import type { SettlementBatcher, SettlementItem } from "@gateway/billing";
import type { Operation } from "@gateway/ai/values";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function ask(
  operation: Operation,
  path: string,
  body: Record<string, unknown>,
  reply: () => Response,
) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: reply });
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
    preset: "openai",
    upstreamBaseUrl: `http://127.0.0.1:${server.port}`,
  });
  cleanups.push(fixture.close, () => void server.stop(true));
  const response = await proxyInferenceRequest({
    deps: fixture.deps,
    operation,
    request: new Request(`http://gw.local${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: fixture.model.publicId, ...body }),
    }),
  });
  return { status: response.status, body: await response.text(), settled };
}

const sse = (...events: string[]) =>
  new Response(events.map((event) => `data: ${event}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
const said = (text: string, finish_reason: string | null = null) =>
  JSON.stringify({ id: "c", choices: [{ index: 0, text, finish_reason }] });
const completions = (reply: () => Response) =>
  ask("completions", "/v1/completions", { prompt: "hi", stream: true }, reply);

for (const [symptom, events] of [
  ["never sent DONE", [said("answer", "stop")]],
  ["sent an unreadable line", [said("answer"), "ping", said("", "stop"), "[DONE]"]],
  ["kept talking after DONE", [said("answer", "stop"), "[DONE]", said("late")]],
] as const)
  test(`symptom: a text completion was lost because the upstream ${symptom}`, async () => {
    const answer = await completions(() => sse(...events));
    expect(answer.status).toBe(200);
    expect(answer.body).toContain("answer");
    expect(answer.body).not.toContain("late");
    expect(answer.body.match(/\[DONE\]/g)).toHaveLength(1);
    expect(answer.body).not.toContain('"error"');
    expect(answer.settled.map(({ errorCode }) => errorCode ?? null)).toEqual([null]);
  });

test("symptom: a text completion was discarded because the upstream broke off", async () => {
  const answer = await completions(() => sse(said("answer")));
  expect(answer.status).toBe(200);
  expect(answer.body).toContain("answer");
  expect(answer.body).toContain('"code":"stream_interrupted"');
  expect(answer.settled).toHaveLength(1);
  expect(answer.settled[0]!.outputTokens).toBeGreaterThan(0n);
});

test("a text completion stream without any answer is not a success", async () => {
  const answer = await completions(() => sse(JSON.stringify({ error: { message: "broken" } })));
  expect(answer.status).toBe(503);
  expect(answer.settled).toHaveLength(0);
});
