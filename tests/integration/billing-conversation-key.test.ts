import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  type BillingAccuracyFixture,
  startBillingAccuracyFixture,
} from "./billing-accuracy-fixture.ts";

let fx: BillingAccuracyFixture;

beforeAll(async () => {
  fx = await startBillingAccuracyFixture([{ name: "claude-m", preset: "anthropic", keys: 4 }]);
}, 60_000);

afterAll(async () => {
  await fx?.stop();
}, 30_000);

const cached = (text: string) => [{ type: "text", text, cache_control: { type: "ephemeral" } }];

async function keysOfFiveTurns(rawKey: string, baseUrl?: string) {
  fx.upstream.calls.length = 0;
  fx.upstream.reply = () =>
    Response.json({
      id: "msg",
      type: "message",
      role: "assistant",
      model: "m",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 1 },
    });
  const messages: unknown[] = [{ role: "user", content: cached("turn 1") }];
  for (let turn = 2; turn <= 6; turn++) {
    const response = await fx.send(
      rawKey,
      { model: "claude-m", max_tokens: 10, messages },
      { path: "/v1/messages", ...(baseUrl ? { baseUrl } : {}) },
    );
    expect(response.status, await response.text()).toBe(200);
    messages.push(
      { role: "assistant", content: "ok" },
      { role: "user", content: cached(`turn ${turn}`) },
    );
  }
  return fx.upstream.calls.map((call) => call.key);
}

test("symptom: five turns of one conversation were spread over four channel keys", async () => {
  const { rawKey } = await fx.seedCustomer();
  const keys = await keysOfFiveTurns(rawKey);
  expect(keys).toHaveLength(5);
  expect(new Set(keys).size).toBe(1);

  await fx.setSetting("session_key_affinity_enabled", false);
  const rotating = await keysOfFiveTurns(rawKey, await fx.startGateway("gw-rotating"));
  expect(new Set(rotating).size).toBe(4);
});
