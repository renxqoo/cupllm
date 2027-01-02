import { expect, test } from "bun:test";
import { readBounded } from "../index.ts";

test("body budgets cancel chunked overflow and timeout instead of buffering forever", async () => {
  let cancels = 0;
  const stream = () =>
    new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(700));
      },
      cancel() {
        cancels++;
      },
    });
  await expect(readBounded(stream(), 1024)).rejects.toThrow("limit");
  expect(cancels).toBe(1);
  const controller = new AbortController();
  const pending = readBounded(new ReadableStream<Uint8Array>(), 1024, controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow();
});

test.each([1, 17, 4096, 65535])(
  "property: a %i-byte body sliced from a pooled buffer retains only its own bytes",
  async (size) => {
    const pool = new Uint8Array(size + 65536).fill(91);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(pool.subarray(17, 17 + size));
        c.close();
      },
    });
    const result = await readBounded(stream, size);
    expect(result.buffer.byteLength).toBe(size);
    pool.fill(0);
    expect(result).toEqual(new Uint8Array(size).fill(91));
  },
);

test.each([1, 7, 1023, 32767, 65536, 65537])(
  "property: reusing a %i-byte upload buffer preserves every fragment and the join budget",
  async (width) => {
    const size = Math.min(196613, width * 257 + 1);
    const payload = Uint8Array.from(
      { length: size },
      (_, i) => (i * 17 + (i >>> 8) + (i >>> 16)) & 255,
    );
    const buffer = new Uint8Array(width);
    let offset = 0;
    let reserved = 0;
    let peak = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (offset === size) return c.close();
          const next = payload.subarray(offset, offset + width);
          buffer.set(next);
          offset += next.length;
          c.enqueue(next.length === width ? buffer : buffer.subarray(0, next.length));
        },
      },
      { highWaterMark: 0 },
    );
    const output = await readBounded(stream, size, undefined, (delta) => {
      reserved += delta;
      peak = Math.max(peak, reserved);
    });
    expect(Buffer.compare(output, payload)).toBe(0);
    expect(reserved).toBe(size);
    expect(peak).toBe(2 * size);
    expect(stream.locked).toBe(false);
  },
);
