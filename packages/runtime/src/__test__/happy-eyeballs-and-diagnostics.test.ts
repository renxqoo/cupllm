import { UpstreamPreDispatchError } from "@gateway/contracts";
import { expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { createBunHttp1Pool } from "../bun-http1.ts";
import { createDialScheduler, dialTargetKey } from "../dial-scheduler.ts";
import { createTransport } from "../network.ts";

test("happy eyeballs preserves shared-link slow multi-IP connections instead of halving deadline into failure", async () => {
  const received: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      received.push(await request.text());
      return new Response("slow-ok");
    },
  });
  const origConnect = Bun.connect;
  const connectSpy = spyOn(Bun, "connect").mockImplementation(((opts: unknown) => {
    return Bun.sleep(260).then(() => {
      const forwarded: unknown = { ...(opts as Record<string, unknown>), hostname: "127.0.0.1" };
      return origConnect(forwarded as Parameters<typeof Bun.connect>[0]);
    }) as ReturnType<typeof Bun.connect>;
  }) as typeof Bun.connect);

  const transport = createTransport(4, {
    dnsLookup: async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "127.0.0.2", family: 4 },
      { address: "127.0.0.3", family: 4 },
    ],
  });
  try {
    const res = await transport.fetchFast(
      new URL(`http://shared-slow.example:${server.port}/v1`),
      {
        method: "POST",
        body: "single-write-payload",
        dispatchDeadline: performance.now() + 450,
      },
      true,
    );
    expect(res.fast).toBe(true);
    if (res.fast) {
      expect(res.status).toBe(200);
      expect(new TextDecoder().decode(res.body)).toBe("slow-ok");
    }
    await Bun.sleep(150);
    expect(received).toEqual(["single-write-payload"]);
  } finally {
    connectSpy.mockRestore();
    transport.close();
    await server.stop(true);
  }
});

test("happy eyeballs fails over rapidly on a blackholed primary IP even with maxConnections=1", async () => {
  const received: string[] = [];
  const healthy = Bun.serve({
    hostname: "::1",
    port: 0,
    async fetch(request) {
      received.push(await request.text());
      return new Response("v6-fast");
    },
  });
  const origConnect = Bun.connect;
  const connectSpy = spyOn(Bun, "connect").mockImplementation(((opts: unknown) => {
    const target = opts as { hostname?: string };
    if (target.hostname === "127.0.0.1") {
      return new Promise(() => undefined) as ReturnType<typeof Bun.connect>;
    }
    return origConnect(opts as Parameters<typeof Bun.connect>[0]);
  }) as typeof Bun.connect);

  const transport = createTransport(1, {
    dnsLookup: async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
    ],
  });
  try {
    const t0 = performance.now();
    const res = await transport.fetchFast(
      new URL(`http://blackhole-v4.example:${healthy.port}/v1`),
      {
        method: "POST",
        body: "only-once",
        dispatchDeadline: performance.now() + 1_200,
      },
      true,
    );
    const elapsed = performance.now() - t0;
    expect(res.fast).toBe(true);
    if (res.fast) {
      expect(res.status).toBe(200);
      expect(new TextDecoder().decode(res.body)).toBe("v6-fast");
    }
    expect(elapsed).toBeLessThan(550);
    expect(received).toEqual(["only-once"]);
  } finally {
    connectSpy.mockRestore();
    transport.close();
    await healthy.stop(true);
  }
});

test("happy eyeballs rotates to a 3rd healthy IP when first two IPs are blackholed and releases losing dial permits", async () => {
  const received: string[] = [];
  const healthy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      received.push(await request.text());
      return new Response("third-ip-ok");
    },
  });
  const dialed: string[] = [];
  const origConnect = Bun.connect;
  const connectSpy = spyOn(Bun, "connect").mockImplementation(((opts: unknown) => {
    const target = opts as { hostname?: string };
    dialed.push(target.hostname ?? "");
    if (target.hostname === "127.0.0.1" || target.hostname === "127.0.0.2") {
      return new Promise(() => undefined) as ReturnType<typeof Bun.connect>;
    }
    const forwarded: unknown = { ...(opts as Record<string, unknown>), hostname: "127.0.0.1" };
    return origConnect(forwarded as Parameters<typeof Bun.connect>[0]);
  }) as typeof Bun.connect);

  const transport = createTransport(2, {
    dial: { concurrency: 1, startsPerSecond: 1000, maxQueueWaitMs: 300 },
    dnsLookup: async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "127.0.0.2", family: 4 },
      { address: "127.0.0.3", family: 4 },
    ],
  });
  try {
    const res = await transport.fetchFast(
      new URL(`http://three-ip.example:${healthy.port}/v1`),
      {
        method: "POST",
        body: "reach-third",
        dispatchDeadline: performance.now() + 500,
      },
      true,
    );
    expect(res.fast).toBe(true);
    if (res.fast) {
      expect(res.status).toBe(200);
      expect(new TextDecoder().decode(res.body)).toBe("third-ip-ok");
    }
    expect(dialed).toEqual(["127.0.0.1", "127.0.0.2", "127.0.0.3"]);
    expect(received).toEqual(["reach-third"]);
  } finally {
    connectSpy.mockRestore();
    transport.close();
    await healthy.stop(true);
  }
});

test("happy eyeballs guarantees at-most-once HTTP write even when two IPs connect simultaneously", async () => {
  const hits: string[] = [];
  const serverA = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      hits.push(`A:${await request.text()}`);
      return new Response("from-A");
    },
  });
  const serverB = Bun.serve({
    hostname: "::1",
    port: serverA.port!,
    async fetch(request) {
      hits.push(`B:${await request.text()}`);
      return new Response("from-B");
    },
  });
  const origConnect = Bun.connect;
  const connectSpy = spyOn(Bun, "connect").mockImplementation(((opts: unknown) => {
    const target = opts as { hostname?: string };
    const delay = target.hostname === "127.0.0.1" ? 85 : 35;
    return Bun.sleep(delay).then(() =>
      origConnect(opts as Parameters<typeof Bun.connect>[0]),
    ) as ReturnType<typeof Bun.connect>;
  }) as typeof Bun.connect);

  const transport = createTransport(4, {
    dnsLookup: async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
    ],
  });
  try {
    const res = await transport.fetchFast(
      new URL(`http://race-once.example:${serverA.port}/v1`),
      {
        method: "POST",
        body: "non-idempotent-post",
        dispatchDeadline: performance.now() + 200,
      },
      true,
    );
    expect(res.fast).toBe(true);
    await Bun.sleep(100);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toEndWith(":non-idempotent-post");
  } finally {
    connectSpy.mockRestore();
    transport.close();
    await serverA.stop(true);
    await serverB.stop(true);
  }
});

test("happy eyeballs stops immediately on non-retryable TLS verification errors without trying backup IPs", async () => {
  const dialed: string[] = [];
  const connectSpy = spyOn(Bun, "connect").mockImplementation(((opts: {
    hostname: string;
    data: unknown;
    socket: {
      open?: (sock: unknown) => void;
      handshake?: (sock: unknown, authorized: boolean, err?: Error) => void;
    };
  }) => {
    dialed.push(opts.hostname);
    const fakeSocket = {
      data: opts.data,
      terminate() {},
      end() {},
      write() {
        return 0;
      },
    };
    queueMicrotask(() => {
      opts.socket.open?.(fakeSocket);
      const certErr = Object.assign(new Error("Hostname/IP does not match certificate"), {
        code: "ERR_TLS_CERT_ALTNAME_INVALID",
      });
      opts.socket.handshake?.(fakeSocket, false, certErr);
    });
    return Promise.resolve(fakeSocket);
  }) as unknown as typeof Bun.connect);

  const transport = createTransport(4, {
    dnsLookup: async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
    ],
  });
  try {
    await expect(
      transport.fetchFast(
        new URL("https://bad-cert.example:443/v1"),
        { method: "POST", body: "secret", dispatchDeadline: performance.now() + 500 },
        true,
      ),
    ).rejects.toMatchObject({ code: "upstream_tls" });
    expect(dialed).toEqual(["127.0.0.1"]);
  } finally {
    connectSpy.mockRestore();
    transport.close();
  }
});

test("pre-dispatch timeout diagnostics distinguish DNS, slot wait, dial queue, TCP connect, TLS handshake, and cancel", async () => {
  let releaseDns!: (addrs: { address: string; family: number }[]) => void;
  const dnsTransport = createTransport(2, {
    dnsLookup: () =>
      new Promise((resolve) => {
        releaseDns = resolve;
      }),
  });
  try {
    await expect(
      dnsTransport.fetchFast(
        new URL("http://slow-dns-diag.example/"),
        { dispatchDeadline: performance.now() + 25 },
        true,
      ),
    ).rejects.toMatchObject({
      code: "upstream_not_dispatched",
      message: "Upstream DNS lookup timed out before dispatch",
    });
    releaseDns([{ address: "127.0.0.1", family: 4 }]);
  } finally {
    dnsTransport.close();
  }

  const entered = Promise.withResolvers<void>();
  const releaseServer = Promise.withResolvers<void>();
  const slowServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      entered.resolve();
      await releaseServer.promise;
      return new Response("ok");
    },
  });
  const slotTransport = createTransport(1);
  const first = slotTransport.fetchFast(slowServer.url, {}, true);
  try {
    await entered.promise;
    await expect(
      slotTransport.fetchFast(slowServer.url, { dispatchDeadline: performance.now() + 25 }, true),
    ).rejects.toMatchObject({
      code: "upstream_not_dispatched",
      message: "Upstream connection slot wait timed out before dispatch",
    });
    releaseServer.resolve();
    await first;
  } finally {
    releaseServer.resolve();
    await first.catch(() => undefined);
    slotTransport.close();
    await slowServer.stop(true);
  }

  const dialScheduler = createDialScheduler(4, {
    concurrency: 1,
    startsPerSecond: 1000,
    maxQueueWaitMs: 500,
  });
  const target = dialTargetKey("127.0.0.1", 44444);
  const heldPermit = dialScheduler.acquire(target, 1);
  expect(heldPermit).not.toBeInstanceOf(Promise);
  try {
    const queued = dialScheduler.acquire(target, 1, undefined, performance.now() + 25);
    await expect(queued).rejects.toMatchObject({
      code: "upstream_not_dispatched",
      message: "Upstream dial queue wait timed out before dispatch",
    });
  } finally {
    if (!(heldPermit instanceof Promise)) heldPermit.release();
    dialScheduler.close();
  }

  const poolDial = createDialScheduler(4, { concurrency: 4, startsPerSecond: 1000 });
  const pool = createBunHttp1Pool(4, poolDial);
  let mode: "tcp" | "tls" = "tcp";
  const connectSpy = spyOn(Bun, "connect").mockImplementation(((opts: {
    data: unknown;
    socket: { open?: (sock: unknown) => void };
  }) => {
    const fakeSocket = {
      data: opts.data,
      terminate() {},
      end() {},
      write() {
        return 0;
      },
    };
    if (mode === "tls") {
      queueMicrotask(() => opts.socket.open?.(fakeSocket));
    }
    return new Promise(() => undefined);
  }) as unknown as typeof Bun.connect);
  try {
    mode = "tcp";
    await expect(
      pool.sendFast({
        hostname: "127.0.0.1",
        port: 443,
        path: "/",
        method: "GET",
        headers: { host: "example.com" },
        dispatchDeadline: performance.now() + 30,
        releaseSlot: () => undefined,
        tls: { rejectUnauthorized: true, serverName: "example.com" },
      }),
    ).rejects.toMatchObject({
      code: "upstream_not_dispatched",
      message: "Upstream TCP connect timed out before dispatch",
    });

    mode = "tls";
    await expect(
      pool.sendFast({
        hostname: "127.0.0.1",
        port: 443,
        fallbackTargets: [{ hostname: "127.0.0.2", port: 443 }],
        path: "/",
        method: "GET",
        headers: { host: "example.com" },
        dispatchDeadline: performance.now() + 80,
        releaseSlot: () => undefined,
        tls: { rejectUnauthorized: true, serverName: "example.com" },
      }),
    ).rejects.toMatchObject({
      code: "upstream_not_dispatched",
      message: "Upstream TLS handshake timed out before dispatch",
    });

    const abort = new AbortController();
    const pending = pool.sendFast({
      hostname: "127.0.0.1",
      port: 443,
      path: "/",
      method: "GET",
      headers: { host: "example.com" },
      signal: abort.signal,
      dispatchDeadline: performance.now() + 500,
      releaseSlot: () => undefined,
      tls: { rejectUnauthorized: true, serverName: "example.com" },
    });
    abort.abort(new Error("client left"));
    await expect(pending).rejects.toMatchObject({
      code: "upstream_not_dispatched",
      message: "Upstream request cancelled before obtaining a connection",
    });
  } finally {
    connectSpy.mockRestore();
    pool.close();
    poolDial.close();
  }

  const stalledSockets = new Set<Socket>();
  const stalledTls = createServer((socket) => {
    stalledSockets.add(socket);
    socket.once("close", () => stalledSockets.delete(socket));
  });
  await once(stalledTls.listen(0, "127.0.0.1"), "listening");
  const addr = stalledTls.address();
  if (!addr || typeof addr === "string") throw new Error("stalled TLS fixture failed");
  const realTransport = createTransport(2);
  try {
    await expect(
      realTransport.fetchFast(
        new URL(`https://127.0.0.1:${addr.port}/`),
        { dispatchDeadline: performance.now() + 60 },
        true,
      ),
    ).rejects.toMatchObject({
      code: "upstream_not_dispatched",
      message: "Upstream TLS handshake timed out before dispatch",
    });
  } finally {
    realTransport.close();
    for (const s of stalledSockets) s.destroy();
    await new Promise<void>((resolve) => stalledTls.close(() => resolve()));
  }
});

test("single-target dial queue timeout without onTiming reports dial queue stage rather than TCP connect", async () => {
  const dialScheduler = createDialScheduler(4, {
    concurrency: 1,
    startsPerSecond: 1000,
    maxQueueWaitMs: 500,
  });
  const pool = createBunHttp1Pool(4, dialScheduler);
  const heldPermit = dialScheduler.acquire(dialTargetKey("127.0.0.1", 44445), 1);
  expect(heldPermit).not.toBeInstanceOf(Promise);
  try {
    await expect(
      pool.sendFast({
        hostname: "127.0.0.1",
        port: 44445,
        path: "/",
        method: "GET",
        headers: { host: "example.com" },
        dispatchDeadline: performance.now() + 30,
        releaseSlot: () => undefined,
        tls: { rejectUnauthorized: true, serverName: "example.com" },
      }),
    ).rejects.toMatchObject({
      code: "upstream_not_dispatched",
      message: "Upstream dial queue wait timed out before dispatch",
    });
  } finally {
    if (!(heldPermit instanceof Promise)) heldPermit.release();
    pool.close();
    dialScheduler.close();
  }
});

test("happy eyeballs does not arm dispatchTimer after synchronous open or evict sole live dial on backup capacity error", async () => {
  const dialScheduler = createDialScheduler(4, {
    concurrency: 4,
    startsPerSecond: 1000,
    maxQueueWaitMs: 500,
  });
  const pool = createBunHttp1Pool(4, dialScheduler);
  const syncOpenSpy = spyOn(Bun, "connect").mockImplementation(((opts: unknown) => {
    const cfg = opts as {
      data: unknown;
      socket: { open?: (s: unknown) => void; data?: (s: unknown, b: Buffer) => void };
    };
    const fakeSocket = {
      data: cfg.data,
      terminate() {},
      end() {},
      write(chunk: string | Buffer) {
        return typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
      },
    };
    cfg.socket.open?.(fakeSocket);
    setTimeout(() => {
      cfg.socket.data?.(
        fakeSocket,
        Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"),
      );
    }, 80);
    return Promise.resolve(fakeSocket);
  }) as unknown as typeof Bun.connect);
  try {
    const res = await pool.sendFast({
      hostname: "127.0.0.1",
      port: 80,
      fallbackTargets: [{ hostname: "127.0.0.2", port: 80 }],
      path: "/",
      method: "GET",
      headers: { host: "sync-open.example" },
      dispatchDeadline: performance.now() + 30,
      releaseSlot: () => undefined,
    });
    expect(res.fast).toBe(true);
    if (res.fast) {
      expect(res.status).toBe(200);
      expect(new TextDecoder().decode(res.body)).toBe("ok");
    }
  } finally {
    syncOpenSpy.mockRestore();
    pool.close();
    dialScheduler.close();
  }

  const capDial = createDialScheduler(4, {
    concurrency: 1,
    startsPerSecond: 1000,
    maxQueueWaitMs: 500,
  });
  const capPool = createBunHttp1Pool(4, capDial);
  const heldBackup = capDial.acquire(dialTargetKey("127.0.0.2", 80), 1);
  expect(heldBackup).not.toBeInstanceOf(Promise);
  let primaryOpened = false;
  let primaryDestroyedBeforeOpen = false;
  const dialedHosts: string[] = [];
  const capSpy = spyOn(Bun, "connect").mockImplementation(((opts: unknown) => {
    const cfg = opts as {
      hostname: string;
      data: unknown;
      socket: { open?: (s: unknown) => void; data?: (s: unknown, b: Buffer) => void };
    };
    dialedHosts.push(cfg.hostname);
    if (cfg.hostname === "127.0.0.1") {
      const fakeSocket = {
        data: cfg.data,
        terminate() {
          if (!primaryOpened) primaryDestroyedBeforeOpen = true;
        },
        end() {},
        write(chunk: string | Buffer) {
          return typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
        },
      };
      setTimeout(() => {
        if (primaryDestroyedBeforeOpen) return;
        primaryOpened = true;
        cfg.socket.open?.(fakeSocket);
        cfg.socket.data?.(
          fakeSocket,
          Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nprimary"),
        );
      }, 240);
      return Promise.resolve(fakeSocket);
    }
    return new Promise(() => undefined) as ReturnType<typeof Bun.connect>;
  }) as unknown as typeof Bun.connect);
  try {
    const capFailSpy = spyOn(capDial, "acquireCancellable").mockImplementation(((
      target: string,
      bytes: number,
      signal?: AbortSignal | null,
      deadline?: number,
    ) => {
      if (target === dialTargetKey("127.0.0.2", 80)) {
        return {
          promise: Bun.sleep(20).then(() => {
            throw new UpstreamPreDispatchError("upstream_capacity", "cap");
          }),
          cancel: () => undefined,
        };
      }
      return createDialScheduler(4, { concurrency: 4, startsPerSecond: 1000 }).acquireCancellable(
        target,
        bytes,
        signal,
        deadline,
      );
    }) as typeof capDial.acquireCancellable);
    try {
      const res = await capPool.sendFast({
        hostname: "127.0.0.1",
        port: 80,
        fallbackTargets: [
          { hostname: "127.0.0.2", port: 80 },
          { hostname: "127.0.0.3", port: 80 },
        ],
        path: "/",
        method: "GET",
        headers: { host: "backup-cap.example" },
        dispatchDeadline: performance.now() + 450,
        releaseSlot: () => undefined,
      });
      expect(res.fast).toBe(true);
      expect(primaryDestroyedBeforeOpen).toBe(false);
      expect(dialedHosts).toContain("127.0.0.3");
      if (res.fast) {
        expect(new TextDecoder().decode(res.body)).toBe("primary");
      }
    } finally {
      capFailSpy.mockRestore();
    }
  } finally {
    capSpy.mockRestore();
    if (!(heldBackup instanceof Promise)) heldBackup.release();
    capPool.close();
    capDial.close();
  }
});
