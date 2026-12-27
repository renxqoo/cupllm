import { afterEach, expect, test } from "bun:test";
import {
  QuotaUnavailableError,
  type ReserveRequest,
  type SettlementBatcher,
} from "@gateway/billing";
import { proxyCountTokensRequest, proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_KEY_HASH, TEST_RAW_KEY } from "./test-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function serve(answer: (request: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/v1`;
}

const json = () =>
  Response.json({
    id: "cmpl-1",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o",
    choices: [
      { index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });

function chat(fields: object = {}): Request {
  return new Request("http://gw.local/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
      ...fields,
    }),
  });
}

test("symptom: a Redis outage answered with two different error codes", async () => {
  const fx = makeGatewayUnitFixture({ upstreamBaseUrl: serve(json) });
  cleanups.push(() => fx.close());
  const down = async () => {
    throw new QuotaUnavailableError("connect ECONNREFUSED 10.0.0.7:6379");
  };
  const quotaGuard = new Proxy(fx.quotaGuard, {
    get: (target, key) =>
      key === "reserve" || key === "isKeyRevoked" ? down : Reflect.get(target, key),
  });
  const deps = { ...fx.deps, quotaGuard };
  const answers = [
    await proxyInferenceRequest({ deps, operation: "chat", request: chat() }),
    await proxyCountTokensRequest({
      deps,
      protocol: "messages",
      request: new Request("http://gw.local/v1/messages/count_tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
      }),
    }),
  ];
  for (const answer of answers) {
    const body = await answer.text();
    expect(answer.status, body).toBe(503);
    expect(body).toContain("quota_unavailable");
    expect(body).toContain("Quota service is temporarily unavailable");
    expect(body).not.toContain("10.0.0.7");
  }
});

test("symptom: requests were still answered while the billing database was down", async () => {
  let calls = 0;
  const upstreamBaseUrl = serve(() => {
    calls += 1;
    return json();
  });
  const fx = makeGatewayUnitFixture({ upstreamBaseUrl });
  cleanups.push(() => fx.close());
  let ready = false;
  const settlementBatcher: SettlementBatcher = {
    submit: (item) => fx.deps.settlementBatcher.submit(item),
    databaseReady: async () => ready,
    checkpoint: async () => true,
    drain: async () => undefined,
  };
  const ask = () =>
    proxyInferenceRequest({
      deps: { ...fx.deps, settlementBatcher },
      operation: "chat",
      request: chat(),
    });
  const rejected = await ask();
  expect(rejected.status).toBe(503);
  expect(await rejected.text()).toContain("database_unavailable");
  expect(calls).toBe(0);
  ready = true;
  expect((await ask()).status).toBe(200);
  expect(calls).toBe(1);
});

test("symptom: a Redis outage during a hold top-up was logged as insufficient balance", async () => {
  const fx = makeGatewayUnitFixture({ upstreamBaseUrl: serve(json) });
  cleanups.push(() => fx.close());
  const errorCodes: unknown[] = [];
  const quotaGuard = new Proxy(fx.quotaGuard, {
    get(target, key) {
      if (key === "topUpHold")
        return async () => {
          throw new QuotaUnavailableError("Redis down");
        };
      if (key !== "reserve") return Reflect.get(target, key);
      return async (request: ReserveRequest) => {
        const result = await target.reserve(request);
        return result.status === "OK"
          ? { ...result, lease: { ...result.lease, holdAtoms: 1n } }
          : result;
      };
    },
  });
  const response = await proxyInferenceRequest({
    deps: {
      ...fx.deps,
      quotaGuard,
      config: { ...fx.deps.config, requestLogMode: "all" },
      settlementBatcher: {
        submit(item) {
          errorCodes.push(item.errorCode);
          return fx.deps.settlementBatcher.submit(item);
        },
        databaseReady: async () => true,
        checkpoint: async () => true,
        drain: async () => undefined,
      },
    },
    operation: "chat",
    request: chat(),
  });
  expect(response.status).toBe(503);
  expect(await response.text()).toContain("quota_unavailable");
  expect(errorCodes).toEqual(["quota_unavailable"]);
});

test.each([
  { name: "caps the output", spentAtoms: 9_000_000n, status: 200, maxTokens: [245] },
  { name: "allows the full output", spentAtoms: 0n, status: 200, maxTokens: [1_000] },
  { name: "rejects the request", spentAtoms: 10_000_000n, status: 402, maxTokens: [] },
])(
  "a member budget with $spentAtoms of 10000000 atoms spent $name",
  async ({ spentAtoms, status, maxTokens }) => {
    const seen: unknown[] = [];
    const upstreamBaseUrl = serve(async (request) => {
      seen.push(((await request.json()) as { max_tokens?: number }).max_tokens);
      return json();
    });
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl });
    cleanups.push(() => fx.close());
    const member = { ...fx.apiKeyRecord, memberUserId: "01960000-0000-7000-8000-000000000088" };
    await fx.quotaGuard.hydrateMemberAllocation({
      organizationId: member.organizationId,
      userId: member.memberUserId,
      currency: "USD",
      allocatedAtoms: 10_000_000n,
      spentAtoms,
      allocationVersion: 1n,
      expiresAtMs: 0,
      revoked: false,
    });
    const response = await proxyInferenceRequest({
      deps: {
        ...fx.deps,
        apiKeyCache: {
          ...fx.deps.apiKeyCache,
          get: async (hash) => (hash === TEST_KEY_HASH ? member : null),
        },
      },
      operation: "chat",
      request: chat({ max_tokens: 1_000 }),
    });
    expect(response.status, await response.text()).toBe(status);
    expect(seen).toEqual([...maxTokens]);
  },
);

test.each([
  ["commits", 200],
  ["fails", 503],
] as const)(
  "symptom: an answer whose unrecorded charge took too long was refused but still billed (charge %s)",
  async (outcome, status) => {
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl: serve(json), settlementTimeoutMs: 500 });
    cleanups.push(() => fx.close());
    const gate = Promise.withResolvers<void>();
    const settlementBatcher: SettlementBatcher = {
      ...fx.deps.settlementBatcher,
      async submit(item) {
        await gate.promise;
        return outcome === "commits"
          ? { requestId: item.requestId, status: "COMMITTED", chargeId: item.id ?? null }
          : { requestId: item.requestId, status: "ERROR", chargeId: null };
      },
    } as SettlementBatcher;
    let answered = false;
    const answer = proxyInferenceRequest({
      deps: { ...fx.deps, settlementBatcher },
      operation: "chat",
      request: chat(),
    }).finally(() => (answered = true));
    await Bun.sleep(800);
    expect(answered).toBe(false);
    gate.resolve();
    const response = await answer;
    expect(response.status).toBe(status);
    expect((await response.text()).includes("Hello")).toBe(outcome === "commits");
  },
);
