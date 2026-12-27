import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  type BillingAccuracyFixture,
  chatAnswer,
  type Json,
  startBillingAccuracyFixture,
  USD,
} from "./billing-accuracy-fixture.ts";
import { waitFor } from "./v6-test-infra.ts";

let fx: BillingAccuracyFixture;
let enforcing = "";
let openGate = () => {};

beforeAll(async () => {
  fx = await startBillingAccuracyFixture([{ name: "chat-m", preset: "openai" }]);
  await fx.setSetting("reservation_session_evidence_mode", "on");
  enforcing = await fx.startGateway("gw-session-on");
  await fx.db`DELETE FROM public.platform_settings WHERE key = 'reservation_session_evidence_mode'`;
}, 60_000);

afterEach(() => openGate());

afterAll(async () => {
  await fx?.stop();
}, 30_000);

const first = { role: "user", content: "word ".repeat(60_000) };
const reply = { role: "assistant", content: "ok" };
const next = { role: "user", content: "hi" };
const measured = { prompt_tokens: 100_000, completion_tokens: 500, total_tokens: 100_500 };
const OUTPUT = 1_000n * 15_000n;
const CONSERVATIVE = (135_000n + 7n + 2n + 4n + 2n + 4n) * 3_000n + OUTPUT;
const MEASURED = 100_506n * 3_000n + OUTPUT;

async function send(rawKey: string, messages: Json[], extra: Json = {}, baseUrl = enforcing) {
  const response = await fx.send(
    rawKey,
    { model: "chat-m", messages, max_tokens: 1_000, ...extra },
    { baseUrl },
  );
  expect(response.status, await response.text()).toBe(200);
}

async function storedConversations() {
  const redis = new Bun.RedisClient(fx.infra.redisUrl);
  try {
    return ((await redis.send("KEYS", ["*:session:evidence:*"])) as string[]).length;
  } finally {
    redis.close();
  }
}

async function heldForSecondTurn(messages: Json[], extra: Json = {}, usage: Json = measured) {
  const { orgId, rawKey } = await fx.seedCustomer(USD * 10n);
  const before = await storedConversations();
  fx.upstream.reply = () => chatAnswer(usage);
  await send(rawKey, [first]);
  if (usage) await waitFor(async () => ((await storedConversations()) > before ? true : null));
  const { promise: opened, resolve } = Promise.withResolvers<void>();
  openGate = resolve;
  fx.upstream.calls.length = 0;
  fx.upstream.reply = () => opened.then(() => chatAnswer(measured));
  const pending = send(rawKey, messages, extra);
  await waitFor(async () => (fx.upstream.calls.length === 1 ? true : null));
  const held = (await fx.quotaGuard.inspectOrgState(orgId))!.reservedAtoms;
  openGate();
  await pending;
  await fx.chargesOnceSettled(orgId, 2);
  return held;
}

test("symptom: a conversation held its whole estimate again on every turn", async () => {
  expect(await heldForSecondTurn([first, reply, next])).toBe(MEASURED);
});

test("an edited history is estimated from scratch", async () => {
  const edited = { ...first, content: `${first.content.slice(0, -5)}work ` };
  expect(await heldForSecondTurn([edited, reply, next])).toBe(CONSERVATIVE);
});

test("different tools are estimated from scratch", async () => {
  const tools = [{ type: "function", function: { name: "f", parameters: {} } }];
  expect(await heldForSecondTurn([first, reply, next], { tools })).toBeGreaterThan(CONSERVATIVE);
});

test("an answer without usage teaches nothing", async () => {
  expect(await heldForSecondTurn([first, reply, next], {}, null)).toBe(CONSERVATIVE);
});

test("shadow mode counts what it would have held without changing the hold", async () => {
  const { orgId, rawKey } = await fx.seedCustomer(USD * 10n);
  const covered = 'stg_gateway_session_inputs_total{outcome="covered"}';
  const exceeded = 'stg_gateway_session_inputs_total{outcome="exceeded"}';
  const [coveredBefore, exceededBefore] = [await fx.metric(covered), await fx.metric(exceeded)];
  const before = await storedConversations();
  fx.upstream.reply = () => chatAnswer(measured);
  await send(rawKey, [first], {}, fx.baseUrl);
  await waitFor(async () => ((await storedConversations()) > before ? true : null));
  const { promise: opened, resolve } = Promise.withResolvers<void>();
  openGate = resolve;
  fx.upstream.calls.length = 0;
  fx.upstream.reply = () => opened.then(() => chatAnswer({ ...measured, prompt_tokens: 100_507 }));
  const pending = send(rawKey, [first, reply, next], {}, fx.baseUrl);
  await waitFor(async () => (fx.upstream.calls.length === 1 ? true : null));
  expect((await fx.quotaGuard.inspectOrgState(orgId))!.reservedAtoms).toBe(CONSERVATIVE);
  openGate();
  await pending;
  expect(await fx.metric(exceeded)).toBe(exceededBefore + 1);
  expect(await fx.metric(covered)).toBe(coveredBefore);
  await fx.expectBooksBalanced();
});
