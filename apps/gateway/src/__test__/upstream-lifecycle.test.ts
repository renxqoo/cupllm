import { afterEach, expect, test } from "bun:test";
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
