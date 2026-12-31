import { describe, expect, test } from "bun:test";
import { forEachSeed, type Random } from "../../../../tests/support/random.ts";
import {
  buildBaseResponseHeaders,
  formatChannelHeaderValue,
  isJsonContentType,
  sanitizeRelayedHeaderValue,
  sanitizeUpstreamContentType,
} from "../inference/response-headers.ts";
import { readUpstreamHeader, relayUpstreamError } from "../inference/upstream-result.ts";
import { readProviderFile } from "../provider-files.ts";
import { makeGatewayUnitFixture } from "./test-fixture.ts";

const ALPHABET = [
  "a",
  "Z",
  "0",
  "-",
  "_",
  " ",
  "\t",
  "\r",
  "\n",
  "\u0000",
  "\u001f",
  "\u007f",
  "%",
  "%20",
  "/",
  ";",
  "=",
  '"',
  "官",
  "方",
  "🚀",
  "\uD800",
  "\uDFFF",
] as const;

function randomText(random: Random, maxLen = 28): string {
  const len = random.int(0, maxLen);
  let out = "";
  for (let i = 0; i < len; i++) out += random.pick(ALPHABET);
  return out;
}

function isStrictPrintableAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function isSafeHeaderAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code !== 0x09 && (code < 0x20 || code > 0x7e)) return false;
  }
  return true;
}

const UNSAFE_MIMES = new Set(["text/html", "application/xhtml+xml", "image/svg+xml"]);

describe("Gateway response header, channel encoding, MIME, and file fast-path properties", () => {
  test("property: formatChannelHeaderValue always yields printable ASCII safe for Headers without throwing (120 seeds)", async () => {
    await forEachSeed(120, (random) => {
      const raw = randomText(random, 40);
      const encoded = formatChannelHeaderValue(raw);
      expect(isStrictPrintableAscii(encoded)).toBe(true);
      expect(() => new Headers({ "x-gateway-channel": encoded })).not.toThrow();
      const res = new Response(null, { headers: { "x-gateway-channel": encoded } });
      expect(res.headers.get("x-gateway-channel")).toBe(encoded);
      const trimmed = raw.trim();
      if (isStrictPrintableAscii(trimmed)) {
        expect(encoded).toBe(trimmed);
      }
    });
  });

  test("property: sanitizeUpstreamContentType never returns unsafe HTML/SVG MIME or non-ASCII bytes (120 seeds)", async () => {
    const bases = [
      "",
      "application/json",
      "application/problem+json",
      "audio/mpeg",
      "text/plain",
      "text/html",
      "TEXT/HTML",
      "application/xhtml+xml",
      "image/svg+xml",
      "application/中文",
      "audio/mp3\r\nX-Inject: 1",
    ] as const;
    await forEachSeed(120, (random) => {
      const base = random.pick(bases);
      const param = random.chance(0.7) ? `; title="${randomText(random, 16)}"` : "";
      const raw = `${base}${param}`;
      const emptyFallback = random.pick(["application/octet-stream", "application/json"] as const);
      const unsafeFallback = random.pick(["application/octet-stream", "application/json"] as const);
      const safe = sanitizeUpstreamContentType(raw, emptyFallback, unsafeFallback);
      expect(isSafeHeaderAscii(safe)).toBe(true);
      const mime = safe.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      expect(UNSAFE_MIMES.has(mime)).toBe(false);
      expect(() => new Headers({ "content-type": safe })).not.toThrow();
      if (UNSAFE_MIMES.has(base.trim().toLowerCase())) {
        expect(safe).toBe(unsafeFallback);
      }
    });
  });

  test("property: sanitizeRelayedHeaderValue drops control/non-ASCII values and preserves trimmed ASCII values (120 seeds)", async () => {
    await forEachSeed(120, (random) => {
      const raw = random.chance(0.1) ? undefined : randomText(random, 32);
      const result = sanitizeRelayedHeaderValue(raw);
      if (result !== null) {
        expect(result.length).toBeGreaterThan(0);
        expect(isSafeHeaderAscii(result)).toBe(true);
        expect(() => new Headers({ etag: result })).not.toThrow();
      } else {
        const trimmed = raw?.trim() ?? "";
        expect(trimmed.length === 0 || !isSafeHeaderAscii(trimmed)).toBe(true);
      }
    });
  });

  test("property: isJsonContentType accepts application/json and +json subtypes and rejects json-seq/non-json", () => {
    const jsonCases = [
      "application/json",
      "APPLICATION/JSON",
      "application/json; charset=utf-8",
      "application/problem+json",
      "application/vnd.api+json; charset=utf-8",
      "  application/ld+json ; profile=test ",
    ];
    const nonJsonCases = [
      "",
      "application/json-seq",
      "application/jsonlines",
      "text/plain",
      "text/event-stream",
      "text/html",
      "application/octet-stream",
      "audio/mpeg",
    ];
    for (const ct of jsonCases) expect(isJsonContentType(ct)).toBe(true);
    for (const ct of nonJsonCases) expect(isJsonContentType(ct)).toBe(false);
  });

  test("property: readUpstreamHeader agrees with Fetch Headers case-insensitively across casing permutations (80 seeds)", async () => {
    const names = ["Content-Type", "Retry-After", "Content-Disposition", "ETag", "X-Custom-Header"];
    await forEachSeed(80, (random) => {
      const record: Record<string, string> = {};
      const headers = new Headers();
      for (const name of names) {
        if (!random.chance(0.6)) continue;
        const cased = [...name]
          .map((ch) => (random.chance(0.5) ? ch.toUpperCase() : ch.toLowerCase()))
          .join("");
        const val = `val-${random.int(1, 999)}`;
        record[cased] = val;
        headers.set(cased, val);
      }
      for (const name of names) {
        const query = [...name]
          .map((ch) => (random.chance(0.5) ? ch.toUpperCase() : ch.toLowerCase()))
          .join("");
        expect(readUpstreamHeader(record, query)).toBe(headers.get(query));
        expect(readUpstreamHeader(headers, query)).toBe(headers.get(query));
      }
    });
  });

  test("property: buildBaseResponseHeaders and relayUpstreamError never throw for arbitrary channel names and content types (60 seeds)", async () => {
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl: "http://127.0.0.1:1/v1" });
    const route = fx.snapshot.routesByModelId.get(fx.model.id)![0]!;
    const candidate = {
      model: fx.model,
      route,
      channelKey: route.channel.keys[0]!,
    };
    const baseCtx = {
      requestId: "01960000-0000-7000-8000-000000000123",
      admitted: { rateLimit: undefined },
    } as Parameters<typeof buildBaseResponseHeaders>[0]["ctx"];
    try {
      await forEachSeed(60, (random) => {
        const channelName = randomText(random, 24);
        const contentType = `${random.pick(["application/json", "text/html", "audio/mpeg"])}; x="${randomText(random, 12)}"`;
        const mutatedCandidate = {
          ...candidate,
          route: { ...route, channel: { ...route.channel, name: channelName } },
        };
        const headers = buildBaseResponseHeaders({
          ctx: baseCtx,
          candidate: mutatedCandidate,
          contentType: sanitizeUpstreamContentType(contentType),
          droppedFields: ["foo.bar", "bad\r\nfield", "valid_1"],
        });
        expect(() => new Headers(headers)).not.toThrow();
        const errRes = relayUpstreamError({
          operation: "chat",
          requestId: baseCtx.requestId,
          channelName,
          status: 400,
          contentType,
          bytes: new TextEncoder().encode('{"error":{"message":"bad"}}'),
        });
        expect(errRes.status).toBe(400);
        expect(isStrictPrintableAscii(errRes.headers.get("x-gateway-channel") ?? "")).toBe(true);
      });
    } finally {
      fx.close();
    }
  });

  test.each([
    'application/json; filename="报告.json"',
    "application/json; name=🙂",
    "text/html",
    "image/svg+xml",
    "application/json\r\nX-Extra: bad",
  ])("property: file metadata survives unsafe upstream content type %j", async (contentType) => {
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl: "http://127.0.0.1:1/v1" });
    const route = fx.snapshot.routesByModelId.get(fx.model.id)![0]!;
    const fileRow = {
      file_id: "file_nonascii",
      container_id: null,
      channel_id: route.channelId,
      channel_key_id: route.channel.keys[0]!.id,
    };
    const fakeDb = ((strings: TemplateStringsArray) => {
      const sql = strings.join(" ");
      if (sql.includes("FROM public.provider_files")) return Promise.resolve([fileRow]);
      return Promise.resolve([]);
    }) as unknown as typeof fx.deps.db;
    const deps = {
      ...fx.deps,
      db: fakeDb,
      transport: {
        ...fx.deps.transport,
        fetchFast: async () => ({
          fast: true as const,
          status: 200,
          contentType,
          headers: { "content-type": contentType },
          body: new TextEncoder().encode(
            JSON.stringify({
              id: "file_nonascii",
              filename: "report.pdf",
              bytes: 128,
              created_at: 1700000000,
              purpose: "assistants_output",
            }),
          ),
        }),
      },
    };
    try {
      const details = await readProviderFile(
        deps,
        fx.apiKeyRecord,
        "file_nonascii",
        undefined,
        new AbortController().signal,
      );
      expect(details.id).toBe("file_nonascii");
      expect(details.name).toBe("report.pdf");
      expect(details.bytes).toBe(128);
    } finally {
      fx.close();
    }
  });
});
