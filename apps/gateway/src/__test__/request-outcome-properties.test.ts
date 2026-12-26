import { expect, test } from "bun:test";
import type { SettlementItem } from "@gateway/billing";
import { createRandom, forEachSeed, type Random } from "../../../../tests/support/random.ts";
import { proxyInferenceRequest } from "../proxy.ts";
import type { InferenceRequestLogEntry } from "../request-log-writer.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

const json = { "content-type": "application/json" };
const sse = { "content-type": "text/event-stream" };
const answer = {
  id: "c1",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};
const delta = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

function streamOf(parts: readonly string[], end: "close" | "stall"): Response {
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (at < parts.length) return controller.enqueue(new TextEncoder().encode(parts[at++]));
      if (end === "close") return controller.close();
      await Bun.sleep(120);
      controller.close();
    },
  });
  return new Response(body, { headers: sse });
}

const upstreams: Record<string, () => Response> = {
  answer: () => Response.json(answer),
  "client error": () => new Response('{"error":{"message":"bad"}}', { status: 422, headers: json }),
  "empty client error": () => new Response(null, { status: 404 }),
  "rate limit": () => new Response("{}", { status: 429, headers: json }),
  "server error": () => new Response("{}", { status: 500, headers: json }),
  "invalid JSON": () => new Response("{", { headers: json }),
  "whole stream": () => streamOf([delta("a"), delta("b", "stop"), "data: [DONE]\n\n"], "close"),
  "empty stream": () => streamOf([], "close"),
  "truncated stream": () => streamOf([delta("a"), delta("b")], "close"),
  "stalled stream": () => streamOf([delta("a")], "stall"),
  "silent stream": () => streamOf([], "stall"),
  "error event": () => streamOf(['data: {"error":{"message":"bad","type":"x"}}\n\n'], "close"),
};

type Interruption = "none" | "client" | "drain" | "cancel";

async function runRequest(input: {
  readonly responses: readonly string[];
  readonly stream: boolean;
  readonly interruption: Interruption;
  readonly delayMs: number;
  readonly settlementFails: boolean;
}) {
  let call = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => upstreams[input.responses[Math.min(call++, input.responses.length - 1)]!]!(),
  });
  const base = `http://127.0.0.1:${server.port}/v1`;
  const settlements: SettlementItem[] = [];
  const logs: InferenceRequestLogEntry[] = [];
  const fixture = makeGatewayUnitFixture({ upstreamBaseUrl: base, secondUpstreamBaseUrl: base });
  const { deps, quotaGuard, apiKeyRecord } = fixture;
  const releases: string[] = [];
  const guard: typeof quotaGuard = Object.assign(Object.create(quotaGuard), {
    releaseHold: async (organizationId: string, requestId: string) => {
      releases.push(requestId);
      return quotaGuard.releaseHold(organizationId, requestId);
    },
  });
  const controller = new AbortController();
  const response = proxyInferenceRequest({
    deps: {
      ...deps,
      quotaGuard: guard,
      requestLogWriter: {
        ...deps.requestLogWriter,
        mode: "full",
        enqueue: (entry) => void logs.push(entry),
      },
      settlementBatcher: {
        ...deps.settlementBatcher,
        submit: async (item) => {
          settlements.push(item);
          if (input.settlementFails) throw new Error("database is down");
          return deps.settlementBatcher.submit(item);
        },
      },
    },
    operation: "chat",
    request: new Request("http://gw.local/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_RAW_KEY}`, ...json },
      body: JSON.stringify({
        model: "gpt-4o",
        stream: input.stream,
        messages: [{ role: "user", content: "hello" }],
      }),
      signal: controller.signal,
    }),
  });
  const interrupt = Bun.sleep(input.delayMs).then(async () => {
    if (input.interruption === "client") controller.abort(new Error("client left"));
    if (input.interruption === "drain") await deps.lifecycle.drain(0, 1_000);
  });
  try {
    const answered = await response;
    if (input.interruption === "cancel") await answered.body?.cancel();
    else await answered.text().catch(() => "");
    await interrupt;
    await deps.lifecycle.drain(1_000, 1_000);
    const lease = await quotaGuard.reserve({
      organizationId: apiKeyRecord.organizationId,
      requestId: "probe",
      maxEstAtoms: 10_000_000_000n,
    });
    return { status: answered.status, settlements, releases, logs, leaked: lease.status !== "OK" };
  } finally {
    fixture.close();
    await server.stop(true);
  }
}

function describeRun(random: Random) {
  return {
    responses: random.times(1, 2, () => random.pick(Object.keys(upstreams))),
    stream: random.chance(0.7),
    interruption: random.pick<Interruption>(["none", "none", "client", "drain", "cancel"]),
    delayMs: random.int(0, 12),
    settlementFails: random.chance(0.15),
  };
}

test("property: every request ends in one settlement or release, one log entry and no held balance", async () => {
  await forEachSeed(25, async (_random, batch) => {
    const seeds = Array.from({ length: 10 }, (_, index) => batch * 1_000 + index);
    await Promise.all(seeds.map((seed) => checkOutcome(createRandom(seed), seed)));
  });
}, 60_000);

async function checkOutcome(random: Random, seed: number): Promise<void> {
  const run = describeRun(random);
  const { settlements, logs, leaked, releases } = await runRequest(run);
  const seen = JSON.stringify({ seed, run, logs: logs.length, settlements: settlements.length });
  expect(leaked, `balance still held: ${seen}`).toBe(false);
  expect(settlements.length, seen).toBeLessThanOrEqual(1);
  expect(releases.length + settlements.length, seen).toBeGreaterThanOrEqual(1);
  expect(logs, seen).toHaveLength(1);
}

test.each([
  ["client", 499, "client_aborted"],
  ["drain", 503, "gateway_draining"],
] as const)(
  "symptom: a request ended by the %s before the first byte left no request log",
  async (interruption, status, code) => {
    const run = await runRequest({
      responses: ["silent stream"],
      stream: true,
      interruption,
      delayMs: 40,
      settlementFails: false,
    });
    expect(run.status).toBe(status);
    expect(run.logs).toMatchObject([
      { http_status: status, error_code: code, attempts: [{ status, error_code: code }] },
    ]);
  },
);

test.each(["active", "cancelled", "unavailable"] as const)(
  "property: a background task with %s initial heartbeat releases admission and dispatches only when active",
  async (state) => {
    const fixture = makeGatewayUnitFixture({
      upstreamBaseUrl: "http://127.0.0.1:9999",
      preset: "openai",
    });
    const { deps, quotaGuard, apiKeyRecord } = fixture;
    let attempts = 0;
    let beats = 0;
    const logs: InferenceRequestLogEntry[] = [];
    const db = Object.assign(async (parts: TemplateStringsArray) => {
      if (parts.join("").includes("heartbeat_at = now()")) {
        beats++;
        if (state === "unavailable") throw new Error("heartbeat unavailable");
        return state === "active" ? [{ id: "active" }] : [];
      }
      return [];
    }, deps.db) as unknown as typeof deps.db;
    try {
      const response = await proxyInferenceRequest({
        deps: {
          ...deps,
          db,
          requestLogWriter: {
            ...deps.requestLogWriter,
            mode: "full",
            enqueue: (entry) => void logs.push(entry),
          },
          transport: {
            ...deps.transport,
            tryPrepareDispatchSync: () => null,
            fetchFast: async () => {
              attempts++;
              return {
                fast: false,
                response: Response.json({ error: { message: "bad" } }, { status: 400 }),
              };
            },
          },
        },
        operation: "responses",
        request: new Request("http://gw.local/v1/responses", {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_RAW_KEY}`, ...json },
          body: JSON.stringify({ model: fixture.model.publicId, input: "hi", background: true }),
        }),
      });
      expect(await response.json()).toMatchObject({ status: "queued" });
      expect(await deps.lifecycle.drain(1000)).toBe(true);
      expect(beats).toBeGreaterThan(0);
      expect(attempts).toBe(state === "active" ? 1 : 0);
      expect(await quotaGuard.inspectOrgState(apiKeyRecord.organizationId)).toMatchObject({
        holdsCount: 0,
        reservedAtoms: 0n,
        inflight: 0,
      });
      expect(logs).toHaveLength(1);
    } finally {
      fixture.close();
    }
  },
);
