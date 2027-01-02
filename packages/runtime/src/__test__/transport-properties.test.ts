import { expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { createDialScheduler } from "../dial-scheduler.ts";
import { createTransport } from "../network.ts";

test.each(["sync", "async"] as const)(
  "property: %s prepared dispatch consumes its reservation once under send, release and invalid-body sequences",
  async (mode) => {
    const received: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        received.push(await request.text());
        return new Response("accepted");
      },
    });
    const transport = createTransport(1);
    const actions = ["send", "release", "stream"] as const;
    try {
      for (const first of actions) {
        for (const second of actions) {
          for (const third of actions) {
            const sequence = [first, second, third];
            const label = sequence.join("/");
            if (mode === "sync") {
              const warmup = await transport.fetchFast(server.url, {}, true);
              expect(warmup, label).toMatchObject({ fast: true, status: 200 });
            }
            const priorCount = received.length;
            const dispatch =
              mode === "sync"
                ? transport.tryPrepareDispatchSync(server.url, true)
                : await transport.prepareDispatch(server.url, label.length, {}, true);
            expect(dispatch, label).not.toBeNull();
            try {
              for (let index = 0; index < sequence.length; index++) {
                const action = sequence[index]!;
                if (action === "release") {
                  dispatch!.release();
                  continue;
                }
                const body = action === "stream" ? new Blob([label]).stream() : label;
                const request = dispatch!.fetchFast({ method: "POST", body });
                if (index !== 0) {
                  await expect(request, label).rejects.toMatchObject({
                    code: "upstream_not_dispatched",
                  });
                } else if (action === "stream") {
                  await expect(request, label).rejects.toBeInstanceOf(TypeError);
                } else {
                  const response = await request;
                  if (response.fast) {
                    expect(response.status, label).toBe(200);
                    expect(new TextDecoder().decode(response.body), label).toBe("accepted");
                  } else {
                    expect(response.response.status, label).toBe(200);
                    expect(await response.response.text(), label).toBe("accepted");
                  }
                }
              }
              expect(received.slice(priorCount), label).toEqual(first === "send" ? [label] : []);
            } finally {
              dispatch?.release();
            }
          }
        }
      }
    } finally {
      transport.close();
      await server.stop(true);
    }
  },
);

const caps = [
  { configured: undefined, capacity: 16 },
  { configured: 1, capacity: 1 },
  { configured: 2, capacity: 2 },
  { configured: 4, capacity: 4 },
];

for (const { configured, capacity } of caps) {
  test(`property: dial reservations saturate at ${capacity} and repeated release transfers one slot`, async () => {
    const scheduler = createDialScheduler(
      8,
      configured === undefined ? {} : { concurrency: configured },
    );
    const aborter = new AbortController();
    try {
      const permits = Array.from({ length: capacity }, () => scheduler.acquire("origin-a", 1));
      for (const permit of permits) expect(permit).not.toBeInstanceOf(Promise);
      const waiting = scheduler.acquire("origin-a", 1, aborter.signal);
      expect(waiting).toBeInstanceOf(Promise);
      const independent = scheduler.acquire("origin-b", 1);
      expect(independent).not.toBeInstanceOf(Promise);
      (await independent).release();

      const released = await permits[0]!;
      released.release();
      released.release();
      const replacement = await waiting;
      const afterDuplicateRelease = scheduler.acquire("origin-a", 1, aborter.signal);
      expect(afterDuplicateRelease).toBeInstanceOf(Promise);
      aborter.abort();
      await expect(afterDuplicateRelease).rejects.toMatchObject({
        code: "upstream_not_dispatched",
      });
      replacement.release();
      for (const permit of permits) (await permit).release();
    } finally {
      scheduler.close();
    }
  });
}

test.each([17, 20])(
  "property: default dial slots isolate two physical targets with %i concurrent TLS handshakes",
  async (requests) => {
    const saturated = new Set<Socket>();
    const independent = new Set<Socket>();
    const reachedLimit = Promise.withResolvers<void>();
    const reachedReplacement = Promise.withResolvers<void>();
    const reachedIndependent = Promise.withResolvers<void>();
    let arrivals = 0;
    const primary = createServer((socket) => {
      saturated.add(socket);
      if (++arrivals === 16) reachedLimit.resolve();
      if (arrivals === 17) reachedReplacement.resolve();
    });
    const secondary = createServer((socket) => {
      independent.add(socket);
      reachedIndependent.resolve();
    });
    const transport = createTransport();
    const aborters = Array.from({ length: requests }, () => new AbortController());
    const otherAborter = new AbortController();
    const attempts: Promise<unknown>[] = [];
    const deadline = AbortSignal.timeout(2000);
    try {
      await Promise.all([
        once(primary.listen(0, "127.0.0.1"), "listening"),
        once(secondary.listen(0, "127.0.0.1"), "listening"),
      ]);
      function fetchThrough(server: typeof primary, aborter: AbortController) {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("TLS fixture did not bind");
        return transport
          .fetchFast(
            new URL(`https://127.0.0.1:${address.port}/`),
            { signal: aborter.signal },
            true,
          )
          .catch((error: unknown) => error);
      }
      async function observe(event: Promise<void>, phase: string) {
        await Promise.race([
          event,
          once(deadline, "abort").then(() => {
            throw new Error(`Timed out at ${phase}; accepted ${arrivals} primary connections`);
          }),
        ]);
      }
      attempts.push(...aborters.map((aborter) => fetchThrough(primary, aborter)));
      await observe(reachedLimit.promise, "initial saturation");
      attempts.push(fetchThrough(secondary, otherAborter));
      await observe(reachedIndependent.promise, "independent target");
      expect(saturated.size).toBe(16);
      expect(independent.size).toBe(1);
      aborters[0]!.abort();
      expect(await attempts[0]).toMatchObject({ code: "upstream_not_dispatched" });
      await observe(reachedReplacement.promise, "replacement connection");
      expect(arrivals).toBe(17);
    } finally {
      for (const aborter of [...aborters, otherAborter]) aborter.abort();
      await Promise.all(attempts);
      transport.close();
      for (const socket of [...saturated, ...independent]) socket.destroy();
      await Promise.all(
        [primary, secondary].map(
          (server) => new Promise<void>((done) => server.close(() => done())),
        ),
      );
    }
  },
);

test.each([19_999, 20_000, 20_001, 29_999])(
  "property: an idle HTTP/1 socket is reusable exactly below the 20-second horizon (%i ms)",
  async (idleMs) => {
    let monotonicTime = 50_000;
    const now = spyOn(performance, "now").mockImplementation(() => monotonicTime);
    const ports: number[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, instance) {
        ports.push(instance.requestIP(request)!.port);
        return new Response("ok");
      },
    });
    const transport = createTransport(4);
    try {
      for (let request = 0; request < 2; request++) {
        const response = await transport.fetchFast(server.url, {}, true);
        expect(response).toMatchObject({ fast: true, status: 200 });
        monotonicTime += idleMs;
      }
      expect(ports).toHaveLength(2);
      expect(ports[0] === ports[1]).toBe(idleMs < 20_000);
    } finally {
      transport.close();
      await server.stop(true);
      now.mockRestore();
    }
  },
);

test.each(["content-length", "chunked", "invalid-size"] as const)(
  "property: slow readers get all queued SSE bytes before a %s framing error",
  async (framing) => {
    const transport = createTransport(1);
    const payloads = [0, 1, 63, 65_537, 172_033].map((length) =>
      Buffer.from(`data: ${"x".repeat(length)}🌊\n\ndata: [DONE]\n\n`),
    );
    let pending: Buffer | undefined;
    const server = createServer((socket) => {
      socket.once("data", () => {
        const payload = pending;
        pending = undefined;
        if (!payload) {
          socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok");
          return;
        }
        const header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n";
        if (framing === "content-length") {
          socket.end(`${header}Content-Length: ${payload.byteLength + 1}\r\n\r\n${payload}`);
        } else {
          const tail = framing === "invalid-size" ? "z\r\n" : "";
          socket.end(
            `${header}Transfer-Encoding: chunked\r\n\r\n${payload.byteLength.toString(16)}\r\n${payload}\r\n${tail}`,
          );
        }
      });
    });
    try {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Server did not bind");
      const url = new URL(`http://127.0.0.1:${address.port}/`);
      for (const payload of payloads) {
        pending = payload;
        const init = { signal: AbortSignal.timeout(2000) };
        const response = await transport.fetchFast(url, init, true);
        if (response.fast) throw new Error("Truncated response reported success");
        const next = await transport.fetch(url, init, true);
        expect(await next.text()).toBe("ok");
        const reader = response.response.body!.getReader();
        const received: Uint8Array[] = [];
        let failure: unknown;
        try {
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            received.push(part.value);
          }
        } catch (err) {
          failure = err;
        } finally {
          reader.releaseLock();
        }
        expect(Buffer.concat(received), `payload bytes: ${payload.byteLength}`).toEqual(payload);
        if (framing === "invalid-size") {
          expect(failure).toMatchObject({ code: "invalid_upstream" });
        } else {
          expect(failure).toBeInstanceOf(Error);
          expect((failure as Error).message).toMatch(
            /Upstream (closed connection prematurely|connection closed)/,
          );
        }
      }
    } finally {
      transport.close();
      server.close();
    }
  },
);

test.each(["signal", "registered", "close"] as const)(
  "property: %s cancellation immediately discards queued SSE bytes",
  async (mode) => {
    const server = createServer((socket) => {
      socket.once("data", () => {
        socket.write(
          "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 999\r\n\r\ndata: waiting\n\n",
        );
      });
    });
    const transport = createTransport(1);
    const abort = new AbortController();
    let cancel!: (error: unknown) => void;
    try {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Server did not bind");
      const url = new URL(`http://127.0.0.1:${address.port}/`);
      const response = await transport.fetch(
        url,
        {
          signal: abort.signal,
          onCancelRegister(handler) {
            cancel = handler;
            return () => {};
          },
        },
        true,
      );
      const reason = new Error("cancelled by caller");
      if (mode === "registered") cancel(reason);
      else if (mode === "signal") abort.abort(reason);
      else transport.close();
      const reader = response.body!.getReader();
      try {
        if (mode === "close")
          await expect(reader.read()).rejects.toThrow("Upstream transport closed");
        else await expect(reader.read()).rejects.toBe(reason);
      } finally {
        reader.releaseLock();
      }
    } finally {
      transport.close();
      server.close();
    }
  },
);

test("property: concurrent large uploads preserve UTF-8 byte counts and surrogate pairs across writes", async () => {
  const bodies = [
    "a".repeat(65_536),
    "a".repeat(65_537),
    ...[65_532, 65_533, 65_534, 65_535, 65_536].map(
      (length) => `${"a".repeat(length)}🌊é中\ud800|\udc00`,
    ),
    "中é🌊x\ud800z\udc00".repeat(256_000),
  ];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = bodies[Number(new URL(request.url).pathname.slice(1))]!;
      const expected = Buffer.from(body);
      const received = await request.bytes();
      return Response.json({
        size: request.headers.get("content-length"),
        equal: expected.equals(received),
      });
    },
  });
  const transport = createTransport(3, { maxQueued: bodies.length });
  try {
    await Promise.all(
      bodies.map(async (body, index) => {
        const response = await transport.fetch(
          new URL(`/${index}`, server.url),
          { method: "POST", body, signal: AbortSignal.timeout(3000) },
          true,
        );
        expect(await response.json(), `body ${index}`).toEqual({
          size: String(Buffer.byteLength(body)),
          equal: true,
        });
      }),
    );
  } finally {
    transport.close();
    await server.stop(true);
  }
});

test("a stalled UTF-8 upload avoids buffering a second copy and releases its slot on cancellation", async () => {
  const receiving = Promise.withResolvers<void>();
  let paused: Socket | undefined;
  const server = createServer((socket) => {
    socket.once("data", () => {
      if (paused) {
        socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok");
      } else {
        socket.pause();
        paused = socket;
        receiving.resolve();
      }
    });
  });
  const transport = createTransport(1);
  const abort = new AbortController();
  const body = "🌊".repeat(3 * 1024 * 1024);
  let written = false;
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server did not bind");
    const url = new URL(`http://127.0.0.1:${address.port}/`);
    Bun.gc(true);
    const before = process.memoryUsage().arrayBuffers;
    const upload = transport
      .fetch(
        url,
        {
          method: "POST",
          body,
          signal: abort.signal,
          onTiming(phase) {
            if (phase === "request_written") written = true;
          },
        },
        true,
      )
      .catch((error: unknown) => error);
    await Promise.race([
      receiving.promise,
      upload.then((result) => {
        throw result;
      }),
    ]);
    const allocated = process.memoryUsage().arrayBuffers - before;
    const reason = new Error("cancel upload");
    abort.abort(reason);
    expect(await upload).toBe(reason);
    expect(written).toBe(false);
    const next = await transport.fetch(url, { signal: AbortSignal.timeout(2000) }, true);
    expect(await next.text()).toBe("ok");
    expect(allocated).toBeLessThan(4 * 1024 * 1024);
  } finally {
    abort.abort();
    paused?.destroy();
    transport.close();
    server.close();
  }
});
