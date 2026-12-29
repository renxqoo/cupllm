import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:net";
import { VertexTokens } from "../cloud-auth.ts";
import { inCidrs, isPublicAddress, validateCidr } from "../ip.ts";
import { Lifecycle } from "../lifecycle.ts";
import { createTransport, safeFetch } from "../network.ts";

describe("runtime boundary and exception security regressions", () => {
  test("symptom EB-01: early HTTP/1.1 response during partial large request write destroys socket instead of reusing and splicing next request", async () => {
    let connCount = 0;
    const server = createServer((socket) => {
      const connId = ++connCount;
      let responded = false;
      socket.on("data", (chunk) => {
        if (connId === 1) {
          if (!responded) {
            responded = true;
            socket.pause();
            socket.write(
              "HTTP/1.1 413 Payload Too Large\r\nConnection: keep-alive\r\nContent-Length: 9\r\n\r\ntoo-large",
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
      expect(res1.status).toBe(413);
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
      server.close();
    }
  });

  test("symptom BV-19: ip utilities reject IPv6 zone IDs and validate IPv4-mapped IPv6 CIDR prefixes without widening", () => {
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
      return new Response(stream, { status: 503 });
    });

    await expect(tokens.get(secret, new AbortController().signal)).rejects.toMatchObject({
      code: "cloud_auth_failed",
    });
    expect(bodyCancelled).toBe(true);
  });

  test("symptom BV-24: port 0 upstream origin and malformed chunked trailers are rejected", async () => {
    await expect(safeFetch(new URL("http://example.com:0/v1"), {}, true)).rejects.toThrow();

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
        let failed = false;
        try {
          const res = await transport.fetch(
            new URL(`http://127.0.0.1:${port}/`),
            { signal: AbortSignal.timeout(2000) },
            true,
          );
          await res.text();
        } catch {
          failed = true;
        }
        expect(failed).toBe(true);
      }
    } finally {
      transport.close();
      server.close();
    }
  });

  test("symptom EB-13(6): lifecycle drain isolates throwing shutdown handlers so remaining handlers still run", async () => {
    const lifecycle = new Lifecycle(10);
    const order: string[] = [];
    const h1 = lifecycle.enterCallback(() => {
      order.push("first");
      h1.release();
      throw new Error("sync boom");
    });
    const h2 = lifecycle.enterCallback(() => {
      order.push("second");
      h2.release();
    });
    await lifecycle.drain(0, 100);
    expect(order).toEqual(["first", "second"]);
  });
});
