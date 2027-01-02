import { afterEach, expect, spyOn, test } from "bun:test";
import { proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});
const encode = (s: string) => new TextEncoder().encode(s);
const data = (text: string, finish = false) =>
  encode(
    "data: " +
      JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt-4o",
        choices: [{ index: 0, delta: { content: text }, finish_reason: finish ? "stop" : null }],
      }) +
      "\n\n",
  );
const headers = { "content-type": "text/event-stream" };
function serve(fetch: () => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  cleanup.push(() => void server.stop(true));
  return `http://127.0.0.1:${server.port}/v1`;
}
function route(primary: () => Response | Promise<Response>) {
  const backupCalls: string[] = [];
  const fx = makeGatewayUnitFixture({
    upstreamBaseUrl: serve(primary),
    secondUpstreamBaseUrl: serve(() => {
      backupCalls.push("backup");
      return new Response(new Blob([data("backup", true), "data: [DONE]\n\n"]), { headers });
    }),
  });
  cleanup.push(fx.close);
  const ask = (firstContentTimeoutMs = 500, streamIdleTimeoutMs = 500) =>
    proxyInferenceRequest({
      deps: {
        ...fx.deps,
        config: { ...fx.deps.config, firstContentTimeoutMs, streamIdleTimeoutMs },
      },
      operation: "chat",
      request: new Request("http://gw.local/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [{ role: "user", content: "hi" }],
          stream: true,
          provider: { sort: "priority" },
        }),
      }),
    });
  return { ask, backupCalls };
}
test("delayed headers and SSE comments must not give the first content a second timeout budget", async () => {
  const { ask, backupCalls } = route(async () => {
    await Bun.sleep(330);
    return new Response(
      new ReadableStream({
        async start(c) {
          c.enqueue(encode(": heartbeat\n\n"));
          await Bun.sleep(330);
          if (c.desiredSize === 0) return;
          c.enqueue(data("late", true));
          c.enqueue(encode("data: [DONE]\n\n"));
          c.close();
        },
      }),
      { headers },
    );
  });
  const reply = await (await ask()).text();
  expect(reply).toContain("backup");
  expect(reply).not.toContain("late");
  expect(backupCalls).toHaveLength(1);
});
test("a key that truncates two streams must cool down for the next request without replaying either prefix", async () => {
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const { ask, backupCalls } = route(
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            upstream = c;
            c.enqueue(data("partial"));
          },
        }),
        { headers },
      ),
  );
  for (let i = 0; i < 2; i++) {
    const reader = (await ask()).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("partial");
    upstream.close();
    const text = new TextDecoder().decode((await reader.read()).value);
    expect((await reader.read()).done).toBe(true);
    expect(text).toContain("stream_truncated");
    expect(backupCalls).toHaveLength(0);
  }
  const result = await ask();
  expect(result.headers.get("x-gateway-channel")).toBe("ch-backup");
  expect(await result.text()).toContain("backup");
  expect(backupCalls).toHaveLength(1);
});

test("a stalled chunked upload times out and never dispatches partial JSON", async () => {
  let contacted = false;
  const fx = makeGatewayUnitFixture({
    upstreamBaseUrl: serve(() => {
      contacted = true;
      return Response.json({});
    }),
  });
  cleanup.push(fx.close);
  const cancel = Promise.withResolvers<void>();
  const request = new Request("http://gw.local/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
    body: new ReadableStream({
      start(c) {
        c.enqueue(encode('{"model":'));
      },
      cancel() {
        cancel.resolve();
      },
    }),
  });
  const answer = await Promise.race([
    proxyInferenceRequest({
      deps: { ...fx.deps, config: { ...fx.deps.config, requestBodyIdleTimeoutMs: 100 } },
      operation: "chat",
      request,
    }),
    Bun.sleep(750).then(() => null),
  ]);
  expect(answer?.status).toBe(408);
  expect(await answer!.text()).toContain("request_body_timeout");
  await cancel.promise;
  expect(contacted).toBe(false);
});

test("aggregate upload pressure rejects excess requests and returns capacity when the stream closes", async () => {
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const fx = makeGatewayUnitFixture({
    upstreamBaseUrl: serve(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(data("accepted"));
              controllers.push(c);
            },
          }),
          { headers },
        ),
    ),
    maxBodyBytes: 4096,
    maxInFlightBodyBytes: 8192,
  });
  cleanup.push(fx.close);
  const ask = () =>
    proxyInferenceRequest({
      deps: fx.deps,
      operation: "chat",
      request: new Request("http://gw.local/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [{ role: "user", content: "a".repeat(3400) }],
          stream: true,
        }),
      }),
    });
  const first = await ask(),
    second = await ask();
  const finish = async (response: Response, index: number) => {
    const c = controllers[index]!;
    c.enqueue(data("ok", true));
    c.enqueue(encode("data: [DONE]\n\n"));
    c.close();
    expect(await response.text()).toContain("[DONE]");
  };
  const excess = await ask();
  expect(excess.status).toBe(503);
  expect(await excess.text()).toContain("body_capacity_exceeded");
  expect(controllers).toHaveLength(2);
  await finish(first, 0);
  const resumed = await ask();
  expect(resumed.status).toBe(200);
  await finish(second, 1);
  await finish(resumed, 2);
});

test.each([true, false])(
  "upstream idle deadline between batches is independent of total duration (heartbeats %s)",
  async (beats) => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const { ask, backupCalls } = route(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              upstream = c;
              c.enqueue(data("started"));
            },
          }),
          { headers },
        ),
    );
    const response = await ask(500, 500);
    const text = response.text();
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(165);
      if (beats) upstream.enqueue(encode(": keepalive\n\n"));
    }
    if (upstream.desiredSize !== 0) {
      upstream.enqueue(data("later"));
      upstream.enqueue(data("", true));
      upstream.enqueue(encode("data: [DONE]\n\n"));
      upstream.close();
    }
    const result = await text;
    expect(result).toContain("started");
    if (beats) {
      expect(result).toContain("later");
      expect(result).toContain("[DONE]");
    } else {
      expect(result).not.toContain("later");
      expect(result).toContain("stream_idle_timeout");
    }
    expect(backupCalls).toHaveLength(0);
  },
);

test("route retry_policy.connect_timeout_ms overrides global connectTimeoutMs in both directions", async () => {
  const backupCalls: string[] = [];
  const primaryServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        id: "chatcmpl-primary",
        object: "chat.completion",
        created: 1,
        model: "gpt-4o",
        choices: [
          { index: 0, message: { role: "assistant", content: "primary" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }),
  });
  cleanup.push(() => void primaryServer.stop(true));
  const backupUrl = serve(() => {
    backupCalls.push("backup");
    return Response.json({
      id: "chatcmpl-backup",
      object: "chat.completion",
      created: 1,
      model: "gpt-4o",
      choices: [
        { index: 0, message: { role: "assistant", content: "backup" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
  });

  const origConnect = Bun.connect;
  const stallSpy = spyOn(Bun, "connect").mockImplementation(((opts: unknown) => {
    const target = opts as { port?: number };
    if (target.port === primaryServer.port) {
      return new Promise(() => undefined) as ReturnType<typeof Bun.connect>;
    }
    return origConnect(opts as Parameters<typeof Bun.connect>[0]);
  }) as typeof Bun.connect);
  try {
    const fxTight = makeGatewayUnitFixture({
      upstreamBaseUrl: `http://127.0.0.1:${primaryServer.port}/v1`,
      secondUpstreamBaseUrl: backupUrl,
      retryPolicy: { connect_timeout_ms: 120 },
    });
    cleanup.push(fxTight.close);
    const t0 = performance.now();
    const res = await proxyInferenceRequest({
      deps: { ...fxTight.deps, config: { ...fxTight.deps.config, connectTimeoutMs: 5_000 } },
      operation: "chat",
      request: new Request("http://gw.local/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [{ role: "user", content: "hi" }],
          stream: false,
          provider: { sort: "priority" },
        }),
      }),
    });
    const elapsed = performance.now() - t0;
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("backup");
    expect(elapsed).toBeLessThan(1_000);
    expect(backupCalls).toHaveLength(1);
  } finally {
    stallSpy.mockRestore();
  }

  const slowSpy = spyOn(Bun, "connect").mockImplementation(((opts: unknown) => {
    const target = opts as { port?: number };
    if (target.port === primaryServer.port) {
      return Bun.sleep(150).then(() =>
        origConnect(opts as Parameters<typeof Bun.connect>[0]),
      ) as ReturnType<typeof Bun.connect>;
    }
    return origConnect(opts as Parameters<typeof Bun.connect>[0]);
  }) as typeof Bun.connect);
  try {
    const fxLoose = makeGatewayUnitFixture({
      upstreamBaseUrl: `http://127.0.0.1:${primaryServer.port}/v1`,
      secondUpstreamBaseUrl: backupUrl,
      retryPolicy: { connect_timeout_ms: 500 },
    });
    cleanup.push(fxLoose.close);
    const res = await proxyInferenceRequest({
      deps: { ...fxLoose.deps, config: { ...fxLoose.deps.config, connectTimeoutMs: 60 } },
      operation: "chat",
      request: new Request("http://gw.local/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [{ role: "user", content: "hi" }],
          stream: false,
          provider: { sort: "priority" },
        }),
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("primary");
    expect(backupCalls).toHaveLength(1);
  } finally {
    slowSpy.mockRestore();
  }
});

test("route retry_policy.first_content_timeout_ms and stream_idle_timeout_ms override global config", async () => {
  const backupCalls: string[] = [];
  const backupUrl = serve(() => {
    backupCalls.push("backup");
    return new Response(new Blob([data("backup", true), "data: [DONE]\n\n"]), { headers });
  });

  const slowFirstUrl = serve(async () => {
    await Bun.sleep(400);
    return new Response(new Blob([data("late", true), "data: [DONE]\n\n"]), { headers });
  });
  const fxFirst = makeGatewayUnitFixture({
    upstreamBaseUrl: slowFirstUrl,
    secondUpstreamBaseUrl: backupUrl,
    retryPolicy: { first_content_timeout_ms: 140 },
  });
  cleanup.push(fxFirst.close);
  const t0 = performance.now();
  const res1 = await proxyInferenceRequest({
    deps: {
      ...fxFirst.deps,
      config: { ...fxFirst.deps.config, firstContentTimeoutMs: 5_000, streamIdleTimeoutMs: 5_000 },
    },
    operation: "chat",
    request: new Request("http://gw.local/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        provider: { sort: "priority" },
      }),
    }),
  });
  expect(res1.status).toBe(200);
  expect(await res1.text()).toContain("backup");
  expect(performance.now() - t0).toBeLessThan(1_000);
  expect(backupCalls).toHaveLength(1);

  const unarySlowUrl = serve(async () => {
    await Bun.sleep(200);
    return Response.json({
      id: "chatcmpl-slow-unary",
      object: "chat.completion",
      created: 1,
      model: "gpt-4o",
      choices: [
        { index: 0, message: { role: "assistant", content: "unary-ok" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
  });
  const fxUnary = makeGatewayUnitFixture({
    upstreamBaseUrl: unarySlowUrl,
    secondUpstreamBaseUrl: backupUrl,
    retryPolicy: { first_content_timeout_ms: 600 },
  });
  cleanup.push(fxUnary.close);
  const res2 = await proxyInferenceRequest({
    deps: { ...fxUnary.deps, config: { ...fxUnary.deps.config, firstContentTimeoutMs: 100 } },
    operation: "chat",
    request: new Request("http://gw.local/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        stream: false,
        provider: { sort: "priority" },
      }),
    }),
  });
  expect(res2.status).toBe(200);
  expect(await res2.text()).toContain("unary-ok");
  expect(backupCalls).toHaveLength(1);

  const idleStallUrl = serve(
    () =>
      new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(data("chunk-1"));
            await Bun.sleep(450);
            if (c.desiredSize !== 0) {
              c.enqueue(data("too-late", true));
              c.enqueue(encode("data: [DONE]\n\n"));
              c.close();
            }
          },
        }),
        { headers },
      ),
  );
  const fxIdle = makeGatewayUnitFixture({
    upstreamBaseUrl: idleStallUrl,
    retryPolicy: { stream_idle_timeout_ms: 150 },
  });
  cleanup.push(fxIdle.close);
  const tIdle = performance.now();
  const res3 = await proxyInferenceRequest({
    deps: {
      ...fxIdle.deps,
      config: { ...fxIdle.deps.config, firstContentTimeoutMs: 5_000, streamIdleTimeoutMs: 5_000 },
    },
    operation: "chat",
    request: new Request("http://gw.local/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    }),
  });
  const body3 = await res3.text();
  expect(body3).toContain("chunk-1");
  expect(body3).toContain("stream_idle_timeout");
  expect(body3).not.toContain("too-late");
  expect(performance.now() - tIdle).toBeLessThan(1_000);
});

test.each([
  [true, 64],
  [false, 64],
  [true, 128],
  [false, 128],
] as const)(
  "property: a 201 MiB upload rejects before upstream dispatch without waiting on cancellation (declared=%s, limit=%i MiB)",
  async (declared, limit) => {
    let calls = 0;
    const fx = makeGatewayUnitFixture({
      ...(limit === 128 && { maxBodyBytes: 128 * 1024 * 1024 }),
      upstreamBaseUrl: serve(() => {
        calls++;
        return Response.json({});
      }),
    });
    cleanup.push(fx.close);
    const cancelled = Promise.withResolvers<void>();
    const cleanupDone = Promise.withResolvers<void>();
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (sent === 201) return c.close();
          sent++;
          c.enqueue(chunk);
        },
        cancel() {
          cancelled.resolve();
          return cleanupDone.promise;
        },
      },
      { highWaterMark: 0 },
    );
    const pending = proxyInferenceRequest({
      deps: fx.deps,
      operation: "chat",
      request: new Request("http://gw.local/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${TEST_RAW_KEY}`,
          "content-type": "application/json",
          ...(declared && { "content-length": String(201 * chunk.length) }),
        },
        body,
      }),
    });
    try {
      await cancelled.promise;
      expect(sent).toBe(declared ? 0 : limit + 1);
      const result = await Promise.race([
        pending,
        new Promise<null>((resolve) => setImmediate(resolve, null)),
      ]);
      expect(result?.status).toBe(413);
      expect(await result!.json()).toMatchObject({ error: { code: "body_too_large" } });
      expect(body.locked).toBe(false);
      expect(calls).toBe(0);
    } finally {
      cleanupDone.resolve();
      await pending;
    }
  },
);
