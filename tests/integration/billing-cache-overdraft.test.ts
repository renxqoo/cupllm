import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { creditTopup } from "@gateway/billing";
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
  fx = await startBillingAccuracyFixture([{ name: "claude-haiku-4-5", preset: "anthropic" }], {
    SNAPSHOT_REFRESH_MS: "1000",
    API_KEY_CACHE_TTL_MS: "1000",
  });
  await configure({
    reservation_session_evidence_mode: "on",
    reservation_cache_mode: "on",
    reservation_cache_recover_hits: 2,
  });
}, 60_000);

afterEach(() => openGate());

afterAll(async () => {
  await fx?.stop();
}, 30_000);

const LIMIT = 500_000_000n;
const FIRST_TURN_COST = 100_000n * 3_750n + 500n * 15_000n;
const FULL_HOLD = 392_257_500n;
const SAVING = 345_000_000n;
const REDUCED_HOLD = 47_257_500n;

const first = {
  role: "user",
  content: [{ type: "text", text: "word ".repeat(45_000), cache_control: { type: "ephemeral" } }],
};
const conversation = [first, { role: "assistant", content: "ok" }, { role: "user", content: "hi" }];
const written = { input_tokens: 0, cache_creation_input_tokens: 100_000, output_tokens: 500 };
const hit = {
  input_tokens: 0,
  cache_read_input_tokens: 100_000,
  cache_creation_input_tokens: 506,
  output_tokens: 100,
};
const miss = { input_tokens: 0, cache_creation_input_tokens: 100_506, output_tokens: 100 };

function answer(usage: Json) {
  const events = [
    {
      type: "message_start",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        stop_reason: null,
        usage: { ...usage, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: usage.output_tokens },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function configure(settings: Record<string, unknown>) {
  for (const [key, value] of Object.entries(settings)) await fx.setSetting(key, value);
  await Bun.sleep(1_500);
}

const moveTransactionsToThePast = () => fx.db`
  UPDATE public.wallet_transactions SET created_at = created_at - interval '2 days',
    idempotency_key = CASE WHEN kind = 'USAGE_BATCH' THEN 'past:' || id::text ELSE idempotency_key END
  WHERE created_at >= date_trunc('day', now(), 'UTC')
`;

async function send(rawKey: string, messages: Json[], maxTokens = 8_192) {
  const response = await fx.send(
    rawKey,
    { model: "claude-haiku-4-5", messages, max_tokens: maxTokens, stream: true },
    { path: "/v1/messages" },
  );
  await response.text();
  return response.status;
}

async function storedConversations() {
  const redis = new Bun.RedisClient(fx.infra.redisUrl);
  try {
    return ((await redis.send("KEYS", ["*:session:evidence:*"])) as string[]).length;
  } finally {
    redis.close();
  }
}

async function customerAfterFirstTurn(cashAtoms: bigint, overdraftAtoms: bigint | null = LIMIT) {
  const customer = await fx.seedCustomer(cashAtoms + FIRST_TURN_COST);
  await fx.db`
    UPDATE public.organizations SET overdraft_limit_atoms = ${overdraftAtoms?.toString() ?? null}::bigint
    WHERE id = ${customer.orgId}::uuid
  `;
  const before = await storedConversations();
  fx.upstream.reply = () => answer(written);
  expect(await send(customer.rawKey, [first], 500)).toBe(200);
  await fx.chargesOnceSettled(customer.orgId);
  await waitFor(async () => ((await storedConversations()) > before ? true : null));
  expect(await fx.cash(customer.orgId)).toBe(cashAtoms);
  return customer;
}

async function heldDuring(
  { orgId, rawKey }: { orgId: string; rawKey: string },
  usage: Json,
  count = 1,
) {
  const { promise: opened, resolve } = Promise.withResolvers<void>();
  openGate = resolve;
  fx.upstream.calls.length = 0;
  fx.upstream.reply = () => opened.then(() => answer(usage));
  const statuses: number[] = [];
  const pending = Array.from({ length: count }, async () => {
    statuses.push(await send(rawKey, conversation));
  });
  await waitFor(async () => (fx.upstream.calls.length + statuses.length === count ? true : null));
  const { reservedAtoms, overdraftAtoms } = (await fx.quotaGuard.inspectOrgState(orgId))!;
  openGate();
  await Promise.all(pending);
  await fx.chargesOnceSettled(orgId, 1 + fx.upstream.calls.length);
  return { held: reservedAtoms, saving: overdraftAtoms, statuses: statuses.sort() };
}

const AT_ONCE = { held: REDUCED_HOLD, saving: SAVING, statuses: [200] };
const IN_FULL = { held: FULL_HOLD, saving: 0n, statuses: [200] };

describe("holding less when the prompt is expected to be cached", () => {
  test("symptom: $0.05 could not continue a cached conversation that costs $0.03", async () => {
    const customer = await customerAfterFirstTurn(50_000_000n);
    expect(await heldDuring(customer, hit)).toEqual(AT_ONCE);
    expect(await fx.cash(customer.orgId)).toBe(16_602_500n);
    expect((await fx.quotaGuard.inspectOrgState(customer.orgId))!.overdraftAtoms).toBe(0n);
    await fx.expectBooksBalanced();
  }, 20_000);

  test("without an overdraft limit the same request is refused before it is sent", async () => {
    const customer = await customerAfterFirstTurn(50_000_000n, 0n);
    expect(await heldDuring(customer, hit)).toMatchObject({ held: 0n, statuses: [402] });
    expect(fx.upstream.calls).toHaveLength(0);
  }, 20_000);

  test("parallel requests share one overdraft limit", async () => {
    const customer = await customerAfterFirstTurn(USD);
    expect(await heldDuring(customer, hit, 4)).toEqual({
      held: REDUCED_HOLD + 2n * FULL_HOLD,
      saving: SAVING,
      statuses: [200, 200, 200, 402],
    });
  }, 20_000);

  test("a miss is charged in full, stays within the limit and stops the reduction until two hits", async () => {
    const customer = await customerAfterFirstTurn(50_000_000n);
    expect(await heldDuring(customer, miss)).toEqual(AT_ONCE);
    expect(await fx.cash(customer.orgId)).toBe(-328_397_500n);
    expect(await send(customer.rawKey, conversation)).toBe(402);
    await creditTopup(fx.db, fx.quotaGuard, {
      organizationId: customer.orgId,
      cashAtoms: 5n * USD,
      idempotencyKey: `repay-${customer.orgId}`,
    });
    expect(await heldDuring(customer, hit)).toEqual(IN_FULL);
    expect(await heldDuring(customer, hit)).toEqual(IN_FULL);
    expect(await heldDuring(customer, hit)).toEqual(AT_ONCE);
    await fx.expectBooksBalanced();
  }, 30_000);
});

describe("who may overdraw", () => {
  const dayMs = 86_400_000;
  const topup = async (orgId: string, atoms: bigint, kind = "TOPUP", ageDays = 8) =>
    fx.db`
      INSERT INTO public.wallet_transactions
        (organization_id, idempotency_key, kind, currency, cash_delta_atoms, balance_version, created_at)
      VALUES (${orgId}::uuid, ${crypto.randomUUID()}, ${kind}, 'USD', ${atoms.toString()}::bigint, 1,
        ${new Date(Date.now() - ageDays * dayMs).toISOString()}::timestamptz)
    `;

  test.each([
    ["$2.50 paid 8 days ago", [[2_500_000_000n, "TOPUP", 8]], AT_ONCE],
    ["$1 paid 8 days ago", [[USD, "TOPUP", 8]], IN_FULL],
    ["$100 paid 6 days ago", [[100n * USD, "TOPUP", 6]], IN_FULL],
    ["$100 adjusted by an operator", [[100n * USD, "ADMIN_ADJUST", 8]], IN_FULL],
    [
      "$100 paid and $99 refunded",
      [
        [100n * USD, "TOPUP", 8],
        [-99n * USD, "REFUND", 0],
      ],
      IN_FULL,
    ],
    [
      "$100 paid with $1 charged back",
      [
        [100n * USD, "TOPUP", 8],
        [-USD, "CHARGEBACK", 0],
      ],
      IN_FULL,
    ],
  ] as const)(
    "%s",
    async (_name, payments, expected) => {
      await fx.setSetting("overdraft_limit_by_currency", { USD: "500000000" });
      const customer = await customerAfterFirstTurn(USD, null);
      for (const [atoms, kind, ageDays] of payments)
        await topup(customer.orgId, atoms, kind, ageDays);
      await Bun.sleep(1_500);
      expect(await heldDuring(customer, hit)).toEqual(expected);
    },
    20_000,
  );

  test("reaching the daily limit on new debt stops every overdraft until the next day", async () => {
    await configure({ overdraft_daily_new_debt_limit_usd_atoms: "300000000" });
    const debtor = await customerAfterFirstTurn(50_000_000n);
    const other = await customerAfterFirstTurn(USD);
    await moveTransactionsToThePast();
    await Bun.sleep(1_500);
    expect(await heldDuring(debtor, miss)).toEqual(AT_ONCE);
    await waitFor(async () =>
      (await fx.metric("stg_gateway_overdraft_suspended")) === 1 ? true : null,
    );
    expect(await heldDuring(other, hit)).toEqual(IN_FULL);
    await waitFor(async () => {
      const [event] = await fx.db<{ occurrences: number }[]>`
        SELECT occurrences::int FROM public.system_events
        WHERE service = 'gateway' AND code = 'overdraft_suspended' AND resolved_at IS NULL
      `;
      return event?.occurrences === 1 ? true : null;
    });
    await moveTransactionsToThePast();
    await waitFor(async () =>
      (await fx.metric("stg_gateway_overdraft_suspended")) === 0 ? true : null,
    );
    expect(await heldDuring(other, hit)).toEqual(AT_ONCE);
  }, 30_000);

  test("shadow mode counts hits and misses without holding less", async () => {
    await configure({ reservation_cache_mode: "shadow" });
    const customer = await customerAfterFirstTurn(USD);
    const name = 'stg_gateway_cache_expectations_total{outcome="hit"}';
    const before = await fx.metric(name);
    expect(await heldDuring(customer, hit)).toEqual(IN_FULL);
    expect(await fx.metric(name)).toBe(before + 1);
  }, 20_000);
});
