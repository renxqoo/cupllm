import { expect, test } from "bun:test";
import type { SettlementItem } from "@gateway/billing";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

async function ask(options: {
  balance: bigint;
  cooling: boolean;
  tokenPrice?: boolean;
  primaryOnly?: boolean;
  subsidyCap?: bigint;
  freeBackup?: boolean;
  minimumBalance?: bigint;
}) {
  const { balance, cooling, tokenPrice, primaryOnly, subsidyCap } = options;
  const primaryId = "01960000-0000-7000-8000-000000000021";
  const backupId = "01960000-0000-7000-8000-000000000022";
  const fx = makeGatewayUnitFixture({
    upstreamBaseUrl: "http://127.0.0.1:1",
    secondUpstreamBaseUrl: "http://127.0.0.1:2",
    customerCard: tokenPrice
      ? { rates: { output_tokens: { numerator: "200", denominator: "1" } } }
      : {
          basis: "REQUEST_COMPLETION",
          rates: { requests: { numerator: "1500", denominator: "1" } },
        },
    customerModifiers: [
      {
        id: "channel-price",
        layer: "PRODUCT",
        priority: 10,
        enabled: true,
        match: { side: "CUSTOMER", channel_id: subsidyCap === undefined ? backupId : primaryId },
        ...(options.freeBackup
          ? {
              kind: "EXACT_RATE_CARD" as const,
              stacking: "EXCLUSIVE" as const,
              rate_card: {
                id: "free-backup",
                side: "CUSTOMER" as const,
                currency: "USD",
                basis: "REQUEST_COMPLETION" as const,
                rates: { requests: { numerator: "0", denominator: "1" } },
                ceilings: { requests: "1" },
              },
            }
          : {
              kind: "MULTIPLIER" as const,
              stacking: "MULTIPLY" as const,
              multiplier: { numerator: "1", denominator: "2" },
            }),
      },
    ],
  });
  try {
    const { deps, snapshot, quotaGuard, apiKeyRecord, model } = fx;
    const { organizationId } = apiKeyRecord;
    if (options.minimumBalance !== undefined)
      Object.assign(apiKeyRecord, { orgMinBalanceAtoms: options.minimumBalance });
    const primary = snapshot.routesByModelId.get(model.id)![0]!;
    if (cooling) deps.router.recordKeyRateLimit(primary.channel.keys[0]!.id, 60_000);
    if (subsidyCap !== undefined)
      Object.assign(primary, {
        fallbackSubsidyPolicy: {
          enabled: true,
          maxSubsidyPerRequestAtoms: subsidyCap,
          maxSubsidyPerHourAtoms: 1_500n,
        },
      });
    await quotaGuard.syncBalance({
      organizationId,
      currency: "USD",
      cashAtoms: balance,
      exactAvailAtoms: balance,
      grantAtoms: 0n,
      subscriptionAtoms: 0n,
      balanceVersion: 2n,
      hydratedAsOfMs: Date.now(),
      frozenDebt: false,
      nextExpiryMs: 0,
    });
    const calls: { port: string; hold: bigint; limit: number }[] = [];
    const settled: SettlementItem[] = [];
    const response = await proxyInferenceRequest({
      operation: "chat",
      request: new Request("http://gw.local/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: model.publicId,
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 24,
          ...(primaryOnly && { provider: { order: ["ch-primary"], allow_fallbacks: false } }),
        }),
      }),
      deps: {
        ...deps,
        transport: {
          ...deps.transport,
          tryPrepareDispatchSync: () => null,
          async fetchFast(url, init) {
            const { max_tokens } = (await new Request(url, init).json()) as { max_tokens: number };
            const hold = (await quotaGuard.inspectOrgState(organizationId))!.reservedAtoms;
            calls.push({ port: url.port, hold, limit: max_tokens });
            return {
              fast: false,
              response: Response.json({
                id: "cmpl-1",
                object: "chat.completion",
                model: model.publicId,
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: "answer" },
                    finish_reason: "stop",
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              }),
            };
          },
        },
        settlementBatcher: {
          ...deps.settlementBatcher,
          submit(item) {
            settled.push(item);
            return deps.settlementBatcher.submit(item);
          },
        },
      },
    });
    const body = await response.json();
    expect(await quotaGuard.inspectOrgState(organizationId)).toMatchObject({
      reservedAtoms: 0n,
      holdsCount: 0,
      inflight: 0,
    });
    if (response.status === 402) {
      expect(body).toMatchObject({ error: { code: "insufficient_balance" } });
      expect(calls).toEqual([]);
      expect(settled).toEqual([]);
    } else {
      expect(response.status).toBe(200);
      expect(body).toMatchObject({ choices: [{ message: { content: "answer" } }] });
    }
    return { status: response.status, calls, settled };
  } finally {
    fx.close();
  }
}

for (const cooling of [false, true]) {
  test.each([749n, 750n, 751n, 1_500n])(
    `the gateway must apply the route discount before checking a balance of %s atoms (primary cooling=${cooling})`,
    async (balance) => {
      const result = await ask({ balance, cooling });
      if (balance < 750n) {
        expect(result.status).toBe(402);
        return;
      }
      const primary = !cooling && balance >= 1_500n;
      const cost = primary ? 1_500n : 750n;
      expect(result.status).toBe(200);
      expect(result.calls).toEqual([{ port: primary ? "1" : "2", hold: cost, limit: 24 }]);
      expect(result.settled).toMatchObject([{ customerCostAtoms: cost, subsidyAtoms: 0n }]);
    },
  );
}

const thresholds = Array.from({ length: 9 }, (_, i) => BigInt(16 + i) * 100n);
test.each(thresholds.flatMap((t) => [t - 1n, t, t + 1n]))(
  "property: the backup admits exactly the affordable output limit at %s atoms",
  async (balance) => {
    const limit = balance < 1600n ? 0 : Math.min(24, Number(balance / 100n));
    const result = await ask({ balance, tokenPrice: true, cooling: false });
    if (!limit) {
      expect(result.status).toBe(402);
      return;
    }
    expect(result.status).toBe(200);
    expect(result.calls).toEqual([{ port: "2", hold: BigInt(limit) * 100n, limit }]);
    expect(result.settled).toMatchObject([{ customerCostAtoms: 500n }]);
  },
);

test("a request restricted to the primary cannot spend on a cheaper excluded channel", async () => {
  const result = await ask({ balance: 750n, cooling: false, primaryOnly: true });
  expect(result.status).toBe(402);
});

test.each([749n, 750n])(
  "a cooled primary must retain its subsidy baseline at a cap of %s atoms",
  async (subsidyCap) => {
    const result = await ask({ balance: 750n, cooling: true, subsidyCap });
    if (subsidyCap < 750n) {
      expect(result.status).toBe(402);
      return;
    }
    expect(result.status).toBe(200);
    expect(result.calls).toEqual([{ port: "2", hold: 750n, limit: 24 }]);
    expect(result.settled).toMatchObject([{ customerCostAtoms: 750n, subsidyAtoms: 750n }]);
  },
);

test.each([0n, 1n])(
  "zero balance must admit a free fallback only when the minimum balance allows it (%s atoms)",
  async (minimumBalance) => {
    const result = await ask({ balance: 0n, cooling: false, freeBackup: true, minimumBalance });
    if (minimumBalance > 0n) {
      expect(result.status).toBe(402);
      return;
    }
    expect(result.status).toBe(200);
    expect(result.calls).toEqual([{ port: "2", hold: 0n, limit: 24 }]);
    expect(result.settled).toMatchObject([{ customerCostAtoms: 0n, subsidyAtoms: 0n }]);
  },
);
