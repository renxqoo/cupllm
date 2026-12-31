import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:net";
import { VertexTokens } from "../cloud-auth.ts";
import { inCidrs, isPublicAddress, validateCidr } from "../ip.ts";
import { Lifecycle } from "../lifecycle.ts";
import { createTransport, safeFetch } from "../network.ts";

describe("runtime boundary and exception security regressions", () => {
  for (const status of [400, 413, 503]) {
    test(`EB-01: early HTTP/1.1 ${status} during a partial upload cannot splice the next request`, async () => {
      const sockets = new Set<import("node:net").Socket>();
      let connCount = 0;
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        const connId = ++connCount;
        let responded = false;
        socket.on("data", (chunk) => {
          if (connId === 1) {
            if (!responded) {
              responded = true;
              socket.pause();
              socket.write(
                `HTTP/1.1 ${status} Upload Rejected\r\nConnection: keep-alive\r\nContent-Length: 9\r\n\r\ntoo-large`,
              );
            }
            return;
          }
          const text = chunk.toString("latin1");
          if (text.startsWith("GET /clean HTTP/1.1\r\n")) {
            socket.write("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nclean");
          } else {
            socket.write("HTTP/1.1 400 Bad Request\r\nContent-Length: 7\r\n\r\nspliced");
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const transport = createTransport(1);
      try {
        const hugeBody = new Uint8Array(8 * 1024 * 1024);
        hugeBody.fill(0x41);
        const res1 = await transport.fetch(
          new URL(`http://127.0.0.1:${port}/upload`),
          {
            method: "POST",
            body: hugeBody,
            signal: AbortSignal.timeout(5000),
          },
          true,
        );
        expect(res1.status).toBe(status);
        expect(await res1.text()).toBe("too-large");

        const res2 = await transport.fetch(
          new URL(`http://127.0.0.1:${port}/clean`),
          { signal: AbortSignal.timeout(5000) },
          true,
        );
        expect(res2.status).toBe(200);
        expect(await res2.text()).toBe("clean");
        expect(connCount).toBe(2);
      } finally {
        transport.close();
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }

  test("symptom BV-19: ip utilities reject IPv6 zone IDs and validate IPv4-mapped IPv6 CIDR prefixes without widening", () => {
    for (let bits = 0; bits <= 32; bits++) {
      const cidr = `::ffff:0.0.0.0/${96 + bits}`;
      expect(validateCidr(cidr)).toBe(`0.0.0.0/${bits}`);
      for (let i = 0; i < 32; i++) {
        const octets = [0, 0, 0, 0];
        octets[Math.floor(i / 8)] = 128 >> (i % 8);
        expect(inCidrs(octets.join("."), [cidr])).toBe(i >= bits);
      }
    }
    expect(() => validateCidr("fe80::1%eth0/64")).toThrow();
    expect(() => validateCidr("::1%lo0/128")).toThrow();
    expect(inCidrs("fe80::1%eth0", ["fe80::/10"])).toBe(false);
    expect(isPublicAddress("2001:4860:4860::8888%eth0")).toBe(false);

    expect(validateCidr("::ffff:10.0.0.0/8")).toBe("::ffff:10.0.0.0/8");
    expect(inCidrs("10.1.2.3", ["::ffff:10.0.0.0/8"])).toBe(false);
    expect(validateCidr("::ffff:10.0.0.0/104")).toBe("10.0.0.0/8");
    expect(inCidrs("10.1.2.3", ["::ffff:10.0.0.0/104"])).toBe(true);
    expect(inCidrs("11.1.2.3", ["::ffff:10.0.0.0/104"])).toBe(false);
    expect(() => validateCidr("::ffff:10.0.0.1/129")).toThrow();
  });

  test("symptom EB-13(5): Vertex token exchange fails with cloud_auth_failed on non-2xx responses without buffering unbounded error bodies", async () => {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const secret = JSON.stringify({
      type: "service_account",
      client_email: "svc@example.invalid",
      private_key: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    });
    for (const status of [301, 400, 401, 429, 500, 503]) {
      let bodyCancelled = false;
      const tokens = new VertexTokens(async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(65536));
          },
          cancel() {
            bodyCancelled = true;
          },
        });
        return new Response(stream, { status });
      });

      await expect(tokens.get(secret, new AbortController().signal)).rejects.toMatchObject({
        code: "cloud_auth_failed",
      });
      expect(bodyCancelled).toBe(true);
    }
  });

  test("symptom BV-24: port 0 upstream origin and malformed chunked trailers are rejected", async () => {
    for (const protocol of ["http", "https"]) {
      await expect(
        safeFetch(new URL(`${protocol}://127.0.0.1:0/v1`), {}, true),
      ).rejects.toMatchObject({ code: "unsafe_upstream" });
    }

    const badTrailers = [
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nBad Trailer Name: value\r\n\r\n",
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nnot-a-header\r\n\r\n",
    ];
    let idx = 0;
    const server = createServer((socket) => {
      socket.once("data", () => {
        socket.end(badTrailers[idx++] ?? badTrailers[0]!);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const transport = createTransport(1);
    try {
      for (let i = 0; i < badTrailers.length; i++) {
        await expect(
          transport
            .fetch(
              new URL(`http://127.0.0.1:${port}/`),
              { signal: AbortSignal.timeout(2000) },
              true,
            )
            .then((response) => response.text()),
        ).rejects.toMatchObject({ code: "invalid_upstream" });
      }
    } finally {
      transport.close();
      server.close();
    }
  });

  test("symptom EB-13(6): lifecycle drain isolates throwing shutdown handlers so remaining handlers still run", async () => {
    for (let failures = 0; failures < 16; failures++) {
      const lifecycle = new Lifecycle(4);
      const order: number[] = [];
      for (let i = 0; i < 4; i++) {
        const handle = lifecycle.enterCallback(() => {
          order.push(i);
          handle.release();
          if (failures & (1 << i)) throw new Error("sync boom");
        });
      }
      expect(await lifecycle.drain(0, 100)).toBe(true);
      expect(order).toEqual([0, 1, 2, 3]);
      expect(lifecycle.size).toBe(0);
      expect(() => lifecycle.enter()).toThrow();
    }
  });
});
