import { expect, test } from "bun:test";
import { chatAnswer, startBillingAccuracyFixture, USD } from "./billing-accuracy-fixture.ts";

test("symptom: a customer paid for an answer that was refused because its charge was slow to commit", async () => {
  const fx = await startBillingAccuracyFixture([{ name: "deepseek-chat", preset: "deepseek" }], {
    SETTLEMENT_TIMEOUT_MS: "500",
  });
  const gate = Promise.withResolvers<void>();
  try {
    fx.upstream.reply = () =>
      chatAnswer({ prompt_tokens: 5_000, completion_tokens: 2_000, total_tokens: 7_000 });
    const { orgId, rawKey } = await fx.seedCustomer();
    Object.assign(fx.quotaGuard.settlementJournal!, {
      record: async () => {
        throw new Error("Redis refused the write");
      },
    });
    const locked = Promise.withResolvers<void>();
    const holding = fx.db.begin(async (tx) => {
      await tx`SELECT 1 FROM public.wallets WHERE organization_id = ${orgId}::uuid FOR UPDATE`;
      locked.resolve();
      await gate.promise;
    });
    await locked.promise;
    const answer = fx.send(rawKey, {
      model: "deepseek-chat",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(await Promise.race([answer, Bun.sleep(1_200)])).toBeUndefined();
    expect(fx.upstream.calls).toHaveLength(1);
    gate.resolve();
    await holding;
    const response = await answer;
    expect(response.status, await response.text()).toBe(200);
    expect([...(await fx.chargesOnceSettled(orgId))]).toMatchObject([
      { status: "SETTLED", customer: "45000000" },
    ]);
    expect(await fx.cash(orgId)).toBe(USD - 45_000_000n);
  } finally {
    gate.resolve();
    await fx.stop();
  }
}, 60_000);
