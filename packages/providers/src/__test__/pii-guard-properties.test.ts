import { describe, expect, test } from "bun:test";
import { forEachSeed, type Random } from "../../../../tests/support/random.ts";
import { createPiiGuard } from "../index.ts";

const secrets = [
  "4111 1111 1111 1111",
  "4111-1111-1111-1111",
  "378282246310005",
  "john.smith@example.com",
  "13800138000",
  "+86 13800138000",
  "+44 20 7946 0958",
  "(415) 555-0199",
  "123-45-6789",
  "sk-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH",
  "AKIAIOSFODNN7EXAMPLE",
  "ghp_0123456789abcdefghij1234",
  "Bearer   eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7VJTUt9Us8cK\nMzEfYyjiWA4R4\n-----END RSA PRIVATE KEY-----",
  "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEF",
];
const noise = [
  "the ",
  "word, ",
  "(note) ",
  "中文内容，",
  "： ",
  "😀",
  "\n",
  "\t",
  "  ",
  "1 2 3 4 5 ",
  "4 8 15 16 23 42 ",
  "2026-12-26 ",
  "a.b_c-d",
  "-----",
  "-----BEGIN ",
  "Bearer ",
  "$1,000.50 ",
  "https://example.com/a?b=c ",
];

function randomText(random: Random): string {
  return random
    .times(0, 30, () => (random.chance(0.15) ? random.pick(secrets) : random.pick(noise)))
    .join("");
}

describe("a guarded stream", () => {
  test("delivers exactly what the guard makes of the whole text, however it is split (seeds 1-3000)", async () => {
    const guard = createPiiGuard({ mode: "redact" });
    await forEachSeed(3000, (random) => {
      const text = randomText(random);
      const stream = guard.openStream();
      const largest = random.pick([1, 4, 40, 400]);
      let delivered = "";
      for (let at = 0; at < text.length;) {
        const size = random.int(1, largest);
        delivered += stream.push(text.slice(at, at + size)).text;
        at += size;
      }
      delivered += stream.end().text;
      expect(delivered).toBe(guard.inspect(text).text);
    });
  });

  test("blocks exactly when the whole text would be blocked, before any part of the secret is delivered (seeds 1-1000)", async () => {
    const guard = createPiiGuard({ mode: "block" });
    await forEachSeed(1000, (random) => {
      const text = randomText(random);
      const { action, findings } = guard.inspect(text);
      const stream = guard.openStream();
      let delivered = "";
      let blocked = false;
      for (let at = 0; at < text.length && !blocked; at += 3) {
        const part = stream.push(text.slice(at, at + 3));
        blocked = part.action === "blocked";
        if (!blocked) delivered += part.text;
      }
      blocked ||= stream.end().action === "blocked";
      expect(blocked).toBe(action === "blocked");
      if (blocked) expect(delivered.length).toBeLessThanOrEqual(findings[0]!.start);
    });
  });

  for (const secret of secrets)
    test(`symptom: ${JSON.stringify(secret.slice(0, 24))} followed by a long word leaked in parts`, () => {
      const guard = createPiiGuard({ mode: "redact" });
      for (let tail = 0; tail < 140; tail++) {
        const stream = guard.openStream();
        let delivered = "";
        for (const char of `see ${secret} ${"b".repeat(tail)}`) delivered += stream.push(char).text;
        delivered += stream.end().text;
        expect(delivered).toStartWith("see ");
        expect(delivered).not.toContain(secret);
        expect(delivered).toContain("[REDACTED");
      }
    });

  test.each(["redact", "block"] as const)(
    "property: repeated spaces and tabs before a token preserve %s findings at every boundary",
    (mode) => {
      const guard = createPiiGuard({ mode });
      for (const count of [63, 64, 65, 16_000]) {
        const whitespace = " \t".repeat(count).slice(0, count);
        for (const token of ["", "x".repeat(19), "x".repeat(20)]) {
          const stream = guard.openStream();
          const prefix = "Bearer" + whitespace;
          expect(stream.push(prefix).text).toBe("");
          for (const part of [" ", "\t", " \t"]) {
            expect(stream.push(part)).toEqual({ action: "pass", text: "", findings: [] });
          }
          expect(stream.push(token).text).toBe("");
          expect(stream.end()).toEqual(guard.inspect(prefix + " \t \t" + token));
        }
      }
    },
  );

  test("a continuing whitespace run still releases text past the unbroken span limit", () => {
    const stream = createPiiGuard({ mode: "redact" }).openStream();
    const prefix = "Bearer" + " ".repeat(16_384 - 6);
    expect(stream.push(prefix).text).toBe("");
    const released = stream.push("\t").text;
    expect(stream.pendingLength).toBeLessThanOrEqual(16_384);
    expect(released + stream.end().text).toBe(prefix + "\t");
  });

  test("ordinary prose is not held back past the current word", () => {
    const stream = createPiiGuard({ mode: "redact" }).openStream();
    for (const word of ["In ", "2026 ", "we ", "shipped ", "中文，"]) stream.push(word);
    expect(stream.pendingLength).toBe(0);
  });

  test("text without any separator is released once it outgrows every secret, and in linear time", () => {
    const stream = createPiiGuard({ mode: "redact" }).openStream();
    const started = performance.now();
    let longest = 0;
    for (let index = 0; index < 100_000; index++) {
      stream.push("AbCd");
      longest = Math.max(longest, stream.pendingLength);
    }
    expect(longest).toBeLessThanOrEqual(16_384 + 4);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
