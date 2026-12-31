import { afterEach, expect, test } from "bun:test";
import {
  QuotaUnavailableError,
  type ReserveRequest,
  type SettlementBatcher,
  type SettlementItem,
  type SettlementItemResult,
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

test.each(["reserve", "isKeyRevoked", "countRequest"] as const)(
  "property: a Redis outage at %s fails admission with the same public error",
  async (operation) => {
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl: serve(json) });
    cleanups.push(() => fx.close());
    const down = async () => {
      throw new QuotaUnavailableError("connect ECONNREFUSED 10.0.0.7:6379");
    };
    const quotaGuard = new Proxy(fx.quotaGuard, {
      get: (target, key) => (key === operation ? down : Reflect.get(target, key)),
    });
    const deps = { ...fx.deps, quotaGuard };
    const answer =
      operation === "reserve"
        ? await proxyInferenceRequest({ deps, operation: "chat", request: chat() })
        : await proxyCountTokensRequest({
            deps,
            protocol: "messages",
            request: new Request("http://gw.local/v1/messages/count_tokens", {
              method: "POST",
              headers: {
                authorization: `Bearer ${TEST_RAW_KEY}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                model: "gpt-4o",
                messages: [{ role: "user", content: "hi" }],
              }),
            }),
          });
    const body = await answer.text();
    expect(answer.status, body).toBe(503);
    expect(body).toContain("quota_unavailable");
    expect(body).toContain("Quota service is temporarily unavailable");
    expect(body).not.toContain("10.0.0.7");
  },
);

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
    await fx.quotaGuard.syncMemberAllocation({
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

const streamAnswer = () => {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id: "cmpl-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "gpt-4o",
              choices: [
                { index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null },
              ],
            })}\n\n`,
          ),
        );
        await Bun.sleep(10);
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id: "cmpl-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "gpt-4o",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            })}\n\ndata: [DONE]\n\n`,
          ),
        );
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};

test.each([false, true])(
  "async settlement fast path delivers immediately while PG commit is slow, then records metrics and stops hold renewal (stream %p)",
  async (stream) => {
    const fx = makeGatewayUnitFixture({
      upstreamBaseUrl: serve(stream ? streamAnswer : json),
      settlementTimeoutMs: 5_000,
    });
    cleanups.push(() => fx.close());
    Object.assign(fx.deps.config, { holdTtlMs: 300, holdRenewIntervalMs: 30 });

    const submitted: SettlementItem[] = [];
    const tracked: Promise<void>[] = [];
    const gate = Promise.withResolvers<SettlementItemResult>();
    let renewCalls = 0;
    const origRenewBatch = fx.quotaGuard.renewHoldBatch.bind(fx.quotaGuard);
    fx.quotaGuard.renewHoldBatch = async (items) => {
      renewCalls += items.length;
      return origRenewBatch(items);
    };

    const settlementBatcher: SettlementBatcher = {
      ...fx.deps.settlementBatcher,
      acceptsAsyncDelivery: () => true,
      submit(item, onRecorded) {
        submitted.push(item);
        queueMicrotask(() => onRecorded?.());
        return gate.promise;
      },
    };

    const startedAt = performance.now();
    const response = await proxyInferenceRequest({
      deps: {
        ...fx.deps,
        settlementBatcher,
        trackPendingSettlement: (work) => {
          tracked.push(work);
        },
      },
      operation: "chat",
      request: chat({ stream }),
    });
    const body = await response.text();
    const elapsedMs = performance.now() - startedAt;

    expect(response.status).toBe(200);
    expect(body).toContain("Hello");
    if (stream) expect(body).toContain("data: [DONE]");
    expect(elapsedMs).toBeLessThan(1_000);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.customerCostAtoms).toBe(40_000n);
    expect(tracked).toHaveLength(1);

    const orgId = fx.apiKeyRecord.organizationId;
    expect((await fx.quotaGuard.inspectOrgState(orgId))?.holdsCount).toBe(1);
    expect(fx.deps.metrics.renderPrometheus()).toContain("stg_gateway_settlement_batches_total 0");

    await Bun.sleep(60);
    expect(renewCalls).toBeGreaterThanOrEqual(1);

    await fx.quotaGuard.releaseHold(orgId, submitted[0]!.requestId);
    gate.resolve({
      requestId: submitted[0]!.requestId,
      chargeId: submitted[0]!.id ?? null,
      organizationId: orgId,
      status: "COMMITTED",
      subDeductedAtoms: 0n,
      grantDeductedAtoms: 0n,
      cashDeductedAtoms: 40_000n,
    });
    await Promise.all(tracked);

    const metricsAfter = fx.deps.metrics.renderPrometheus();
    expect(metricsAfter).toContain("stg_gateway_settlement_batches_total 1");
    expect(metricsAfter).toContain("stg_gateway_settlement_errors_total 0");
    expect((await fx.quotaGuard.inspectOrgState(orgId))?.holdsCount).toBe(0);

    const renewCallsAfterSettle = renewCalls;
    await Bun.sleep(80);
    expect(renewCalls).toBe(renewCallsAfterSettle);
  },
);

test("async settlement fast path preserves journal-owned hold and reports settlement_lost on background error", async () => {
  const fx = makeGatewayUnitFixture({ upstreamBaseUrl: serve(json) });
  cleanups.push(() => fx.close());
  const submitted: SettlementItem[] = [];
  const tracked: Promise<void>[] = [];
  const gate = Promise.withResolvers<SettlementItemResult>();
  const settlementBatcher: SettlementBatcher = {
    ...fx.deps.settlementBatcher,
    acceptsAsyncDelivery: () => true,
    submit(item, onRecorded) {
      submitted.push(item);
      queueMicrotask(() => onRecorded?.());
      return gate.promise;
    },
  };

  const errorLines: string[] = [];
  const origConsoleError = console.error;
  console.error = (line: string) => void errorLines.push(String(line));
  try {
    const response = await proxyInferenceRequest({
      deps: {
        ...fx.deps,
        settlementBatcher,
        trackPendingSettlement: (work) => {
          tracked.push(work);
        },
      },
      operation: "chat",
      request: chat(),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Hello");

    const orgId = fx.apiKeyRecord.organizationId;
    expect((await fx.quotaGuard.inspectOrgState(orgId))?.holdsCount).toBe(1);

    gate.resolve({
      requestId: submitted[0]!.requestId,
      chargeId: null,
      organizationId: orgId,
      status: "ERROR",
      errorCode: "PG_WRITE_FAILED",
      error: "Disk full",
      subDeductedAtoms: 0n,
      grantDeductedAtoms: 0n,
      cashDeductedAtoms: 0n,
    });
    await Promise.all(tracked);

    expect((await fx.quotaGuard.inspectOrgState(orgId))?.holdsCount).toBe(1);
    const metricsText = fx.deps.metrics.renderPrometheus();
    expect(metricsText).toContain("stg_gateway_settlement_batches_total 1");
    expect(metricsText).toContain("stg_gateway_settlement_errors_total 1");
    expect(errorLines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        service: "gateway",
        event: "settlement_lost",
        request_id: submitted[0]!.requestId,
        error_code: "PG_WRITE_FAILED",
        customer_cost_atoms: "40000",
      }),
    );
  } finally {
    console.error = origConsoleError;
  }
});

test.each([
  ["commits", 200],
  ["fails", 503],
] as const)(
  "symptom: async delivery without Redis journal confirmation must wait for PG commit (charge %s)",
  async (outcome, status) => {
    const fx = makeGatewayUnitFixture({
      upstreamBaseUrl: serve(json),
      settlementTimeoutMs: 500,
    });
    cleanups.push(() => fx.close());
    const gate = Promise.withResolvers<SettlementItemResult>();
    let submittedItem: SettlementItem | undefined;
    const settlementBatcher: SettlementBatcher = {
      ...fx.deps.settlementBatcher,
      acceptsAsyncDelivery: () => true,
      submit(item) {
        submittedItem = item;
        return gate.promise;
      },
    };

    let answered = false;
    const answer = proxyInferenceRequest({
      deps: { ...fx.deps, settlementBatcher },
      operation: "chat",
      request: chat(),
    }).finally(() => {
      answered = true;
    });

    await Bun.sleep(150);
    expect(answered).toBe(false);
    expect(submittedItem).toBeDefined();

    const orgId = fx.apiKeyRecord.organizationId;
    if (outcome === "commits") {
      await fx.quotaGuard.releaseHold(orgId, submittedItem!.requestId);
    }
    gate.resolve({
      requestId: submittedItem!.requestId,
      chargeId: outcome === "commits" ? (submittedItem!.id ?? null) : null,
      organizationId: orgId,
      status: outcome === "commits" ? "COMMITTED" : "ERROR",
      ...(outcome === "fails" ? { errorCode: "PG_WRITE_FAILED", error: "Commit failed" } : {}),
      subDeductedAtoms: 0n,
      grantDeductedAtoms: 0n,
      cashDeductedAtoms: outcome === "commits" ? 40_000n : 0n,
    });

    const response = await answer;
    expect(response.status).toBe(status);
    expect((await response.text()).includes("Hello")).toBe(outcome === "commits");
    expect((await fx.quotaGuard.inspectOrgState(orgId))?.holdsCount).toBe(0);
  },
);

test.each(["settlement_claimed", "billing_unavailable"] as const)(
  "symptom: background settlement rejection with %s still emits settlement_lost and preserves owned hold",
  async (errorCode) => {
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl: serve(json) });
    cleanups.push(() => fx.close());
    const submitted: SettlementItem[] = [];
    const tracked: Promise<void>[] = [];
    const gate = Promise.withResolvers<SettlementItemResult>();
    const settlementBatcher: SettlementBatcher = {
      ...fx.deps.settlementBatcher,
      acceptsAsyncDelivery: () => true,
      submit(item, onRecorded) {
        submitted.push(item);
        queueMicrotask(() => onRecorded?.());
        return gate.promise;
      },
    };

    const errorLines: string[] = [];
    const origConsoleError = console.error;
    console.error = (line: string) => void errorLines.push(String(line));
    try {
      const response = await proxyInferenceRequest({
        deps: {
          ...fx.deps,
          settlementBatcher,
          trackPendingSettlement: (work) => {
            tracked.push(work);
          },
        },
        operation: "chat",
        request: chat(),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Hello");

      const orgId = fx.apiKeyRecord.organizationId;
      gate.resolve({
        requestId: submitted[0]!.requestId,
        chargeId: null,
        organizationId: orgId,
        status: "ERROR",
        errorCode,
        error: "Ownership lost in background",
        subDeductedAtoms: 0n,
        grantDeductedAtoms: 0n,
        cashDeductedAtoms: 0n,
      });
      await Promise.all(tracked);

      expect((await fx.quotaGuard.inspectOrgState(orgId))?.holdsCount).toBe(1);
      expect(errorLines.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          service: "gateway",
          event: "settlement_lost",
          request_id: submitted[0]!.requestId,
          error_code: errorCode,
        }),
      );
    } finally {
      console.error = origConsoleError;
    }
  },
);

test("symptom: background settlement rejection throwing an error preserves journal-owned hold and reports settlement_lost", async () => {
  const fx = makeGatewayUnitFixture({ upstreamBaseUrl: serve(json) });
  cleanups.push(() => fx.close());
  const submitted: SettlementItem[] = [];
  const tracked: Promise<void>[] = [];
  const gate = Promise.withResolvers<SettlementItemResult>();
  const settlementBatcher: SettlementBatcher = {
    ...fx.deps.settlementBatcher,
    acceptsAsyncDelivery: () => true,
    submit(item, onRecorded) {
      submitted.push(item);
      queueMicrotask(() => onRecorded?.());
      return gate.promise;
    },
  };

  const errorLines: string[] = [];
  const origConsoleError = console.error;
  console.error = (line: string) => void errorLines.push(String(line));
  try {
    const response = await proxyInferenceRequest({
      deps: {
        ...fx.deps,
        settlementBatcher,
        trackPendingSettlement: (work) => {
          tracked.push(work);
        },
      },
      operation: "chat",
      request: chat(),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Hello");

    gate.reject(new Error("Unexpected settlement crash"));
    await Promise.all(tracked);

    expect((await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount).toBe(
      1,
    );
    expect(errorLines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        service: "gateway",
        event: "settlement_lost",
        request_id: submitted[0]!.requestId,
      }),
    );
  } finally {
    console.error = origConsoleError;
  }
});

test.each([false, true])(
  "property: Redis-only recovery retains the hold without confirming success (async %p)",
  async (asyncDelivery) => {
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl: serve(json) });
    cleanups.push(() => fx.close());
    const settlementBatcher: SettlementBatcher = {
      ...fx.deps.settlementBatcher,
      acceptsAsyncDelivery: () => asyncDelivery,
      async submit(item) {
        return {
          requestId: item.requestId,
          organizationId: item.organizationId,
          chargeId: null,
          status: "ERROR",
          recoveryPending: true,
          subDeductedAtoms: 0n,
          grantDeductedAtoms: 0n,
          cashDeductedAtoms: 0n,
        };
      },
    };
    const response = await proxyInferenceRequest({
      deps: { ...fx.deps, settlementBatcher },
      operation: "chat",
      request: chat(),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "billing_unavailable" } });
    expect((await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount).toBe(
      1,
    );
  },
);

test.each([false, true])(
  "when acceptsAsyncDelivery returns false, settlement falls back to synchronous backpressure and refuses failures with 503 (stream %p)",
  async (stream) => {
    const fx = makeGatewayUnitFixture({
      upstreamBaseUrl: serve(stream ? streamAnswer : json),
      settlementTimeoutMs: 500,
    });
    cleanups.push(() => fx.close());
    const gate = Promise.withResolvers<SettlementItemResult>();
    let submittedItem: SettlementItem | undefined;
    const settlementBatcher: SettlementBatcher = {
      ...fx.deps.settlementBatcher,
      acceptsAsyncDelivery: () => false,
      submit(item) {
        submittedItem = item;
        return gate.promise;
      },
    };

    let finished = false;
    const requestPromise = (async () => {
      const res = await proxyInferenceRequest({
        deps: { ...fx.deps, settlementBatcher },
        operation: "chat",
        request: chat({ stream }),
      });
      const text = await res.text();
      finished = true;
      return { status: res.status, text };
    })();

    await Bun.sleep(150);
    expect(finished).toBe(false);
    expect(submittedItem).toBeDefined();

    gate.resolve({
      requestId: submittedItem!.requestId,
      chargeId: null,
      organizationId: fx.apiKeyRecord.organizationId,
      status: "ERROR",
      errorCode: "PG_UNAVAILABLE",
      error: "Database unreachable",
      subDeductedAtoms: 0n,
      grantDeductedAtoms: 0n,
      cashDeductedAtoms: 0n,
    });

    const outcome = await requestPromise;
    if (stream) {
      expect(outcome.status).toBe(200);
      expect(outcome.text).toContain("billing_unavailable");
      expect(outcome.text).not.toContain("PG_UNAVAILABLE");
      expect(outcome.text).not.toContain("data: [DONE]");
    } else {
      expect(outcome.status).toBe(503);
      expect(outcome.text).toContain("billing_unavailable");
      expect(outcome.text).not.toContain("PG_UNAVAILABLE");
      expect(outcome.text).not.toContain("Hello");
    }
    expect((await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount).toBe(
      0,
    );
  },
);

test.each(["settlement_claimed", "billing_unavailable"] as const)(
  "symptom: async delivery with checkpointed stream bypassed final ownership on %s and delivered unsaved tail",
  async (errorCode) => {
    const encoder = new TextEncoder();
    const mkChunk = (content: string, outputTokens: number) =>
      encoder.encode(
        `data: ${JSON.stringify({
          id: "cmpl-1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-4o",
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: outputTokens,
            total_tokens: 10 + outputTokens,
          },
        })}\n\n`,
      );
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const upstreamBaseUrl = serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              upstream = controller;
              controller.enqueue(mkChunk("first", 5));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl });
    Object.assign(fx.deps.config, { holdRenewIntervalMs: 60_000 });
    cleanups.push(() => fx.close());

    const checkpoints: SettlementItem[] = [];
    const charges: SettlementItem[] = [];
    const sources: (string | undefined)[] = [];
    const settlementBatcher: SettlementBatcher = {
      ...fx.deps.settlementBatcher,
      acceptsAsyncDelivery: () => true,
      checkpoint: async (item) => {
        checkpoints.push(item);
        return true;
      },
      submit: async (item, _onRecorded, source) => {
        charges.push(item);
        sources.push(source);
        return {
          requestId: item.requestId,
          organizationId: item.organizationId,
          chargeId: null,
          status: "ERROR",
          errorCode,
          error: "Stream ownership lost",
          subDeductedAtoms: 0n,
          grantDeductedAtoms: 0n,
          cashDeductedAtoms: 0n,
        };
      },
    };

    const response = await proxyInferenceRequest({
      deps: { ...fx.deps, settlementBatcher },
      operation: "chat",
      request: chat({ stream: true }),
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    try {
      const first = decoder.decode((await reader.read()).value);
      expect(first).toContain("first");
      for (let i = 0; i < 400 && checkpoints.length === 0; i++) await Bun.sleep(5);
      expect(checkpoints).toHaveLength(1);

      upstream.enqueue(
        Buffer.concat([
          mkChunk("unsaved-tail", 50),
          encoder.encode('data: {"error":{"message":"upstream broke","type":"server_error"}}\n\n'),
        ]),
      );
      upstream.close();

      let tail = "";
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        tail += decoder.decode(r.value);
      }
      expect(sources).toEqual(["stream"]);
      expect(charges).toHaveLength(1);
      expect(tail).not.toContain("unsaved-tail");
      expect(tail).not.toContain("data: [DONE]");
      expect(tail).toContain("billing_unavailable");
      expect(
        (await fx.quotaGuard.inspectOrgState(fx.apiKeyRecord.organizationId))?.holdsCount,
      ).toBe(1);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  },
);
