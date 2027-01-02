import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { createRequestBodyBudget, readGatewayBody } from "../inference/request-body.ts";

const deps = { config: { maxBodyBytes: 131072, requestBodyIdleTimeoutMs: 500 } };

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

function upload(length: number | null) {
  const client = new AbortController();
  const drain = new AbortController();
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      writer = c;
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request("http://gw.local/v1/chat/completions", {
    method: "POST",
    signal: client.signal,
    headers: length === null ? {} : { "content-length": String(length) },
    body,
  });
  return {
    writer,
    client,
    drain,
    cancelled: () => cancelled,
    input: { request, deps, drainSignal: drain.signal },
  };
}

test.each([null, 4, 4096, 65535, 65536, 65537])(
  "property: regular progress keeps an upload alive past the idle deadline (content-length %s)",
  async (declared) => {
    const { input, writer } = upload(declared);
    const payload = Uint8Array.from({ length: declared ?? 257 }, (_, i) => i & 255);
    const result = readGatewayBody(input).catch((error: unknown) => error);
    for (let i = 0; i < 4; i++) {
      writer.enqueue(payload.subarray((i * payload.length) >> 2, ((i + 1) * payload.length) >> 2));
      await jest.advanceTimersByTimeAsync(200);
    }
    writer.close();
    const output = await result;
    expect(output).toBeInstanceOf(Uint8Array);
    expect(output).toEqual(payload);
  },
);

test.each([
  ["client", 499, "client_aborted"],
  ["drain", 503, "gateway_draining"],
  ["idle", 408, "request_body_timeout"],
] as const)(
  "property: %s interrupts a partially read body and cancels its source even with content-length",
  async (reason, status, code) => {
    for (const length of [null, 1024, 65536, 65537]) {
      const source = upload(length);
      const result = readGatewayBody(source.input).catch((error: unknown) => error);
      source.writer.enqueue(new Uint8Array(17));
      await jest.advanceTimersByTimeAsync(100);
      if (reason !== "idle") source[reason].abort();
      await jest.advanceTimersByTimeAsync(500);
      expect(await result).toMatchObject({ status, code });
      expect(source.cancelled(), String(length)).toBe(true);
    }
  },
);

test.each([1, 4095, 65535])(
  "property: %i received bytes count toward the shared capacity before a declared body finishes",
  async (received) => {
    const budget = createRequestBodyBudget(2 * deps.config.maxBodyBytes);
    const other = budget.open();
    other.track(2 * deps.config.maxBodyBytes - received);
    const lease = budget.open();
    const { input, writer, cancelled } = upload(received + 2);
    const result = readGatewayBody({ ...input, onBodyBytes: lease.track }).catch(
      (error: unknown) => error,
    );
    writer.enqueue(new Uint8Array(received));
    await jest.advanceTimersByTimeAsync(100);
    expect(cancelled()).toBe(false);
    writer.enqueue(new Uint8Array(1));
    await jest.advanceTimersByTimeAsync(500);
    expect(await result).toMatchObject({ status: 503, code: "body_capacity_exceeded" });
    expect(cancelled()).toBe(true);
    lease.release();
    expect(() => other.track(received)).not.toThrow();
  },
);

test.each(["client", "drain"] as const)(
  "property: %s cancellation before the read releases the upload source regardless of framing",
  async (reason) => {
    for (const length of [null, 1024, 65537]) {
      const source = upload(length);
      source[reason].abort();
      await expect(readGatewayBody(source.input)).rejects.toMatchObject({
        code: reason === "client" ? "client_aborted" : "gateway_draining",
      });
      expect(source.cancelled()).toBe(true);
    }
  },
);
