import { expect, test } from "bun:test";
import { SSEParser } from "../wire/sse.ts";
import { type SSEEvent } from "../../index.ts";
import { createRandom } from "../../../../../tests/support/random.ts";

const SEED = 20261130;
const encoder = new TextEncoder();

type Expected = { event: string; id: string; data: string; wire: string };

const alphabet = ["a", "Z", "0", " ", ":", "é", "中", "🌍", "﻿", "{", '"', "\\"];
const terminators = ["\n", "\r", "\r\n"];

function randomText(rng: () => number, max: number): string {
  let out = "";
  const length = Math.floor(rng() * max);
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

function randomLine(rng: () => number): string {
  const pick = rng();
  if (pick < 0.45) return `data: ${randomText(rng, 12)}`;
  if (pick < 0.55) return `data:${randomText(rng, 6)}`;
  if (pick < 0.62) return "data";
  if (pick < 0.72) return `event: ${["message", "delta", "done"][Math.floor(rng() * 3)]}`;
  if (pick < 0.8) return `id: ${rng() < 0.2 ? "x\0y" : randomText(rng, 5)}`;
  if (pick < 0.9) return `: ${randomText(rng, 8)}`;
  return `retry: ${Math.floor(rng() * 1000)}`;
}

function randomStream(rng: () => number) {
  const blocks: string[][] = [];
  let wire = rng() < 0.3 ? "﻿" : "";
  const blockSizes: number[] = [];
  const count = 1 + Math.floor(rng() * 6);
  for (let b = 0; b < count; b++) {
    const lines: string[] = [];
    let raw = "";
    const lineCount = 1 + Math.floor(rng() * 4);
    for (let l = 0; l < lineCount; l++) {
      let line = randomLine(rng);
      while (line.includes("\r") || line.includes("\n")) line = randomLine(rng);
      lines.push(line);
      raw += line + terminators[Math.floor(rng() * terminators.length)];
    }
    let blank = terminators[Math.floor(rng() * terminators.length)]!;
    if (raw.endsWith("\r") && blank === "\n") blank = "\r\n";
    raw += blank;
    blocks.push(lines);
    blockSizes.push(encoder.encode(raw).byteLength);
    wire += raw;
  }
  return { bytes: encoder.encode(wire), blocks, maxBlock: Math.max(...blockSizes) };
}

function reference(blocks: string[][]): Expected[] {
  return blocks.map((lines) => {
    const data: string[] = [];
    let event = "message";
    let id = "";
    for (const line of lines) {
      const colon = line.indexOf(":");
      const name = colon < 0 ? line : line.slice(0, colon);
      const raw = colon < 0 ? "" : line.slice(colon + 1);
      const value = raw.startsWith(" ") ? raw.slice(1) : raw;
      if (name === "data") data.push(value);
      else if (name === "event") event = value;
      else if (name === "id" && !value.includes("\0")) id = value;
    }
    return { event, id, data: data.join("\n"), wire: `${lines.join("\n")}\n\n` };
  });
}

function randomPartition(bytes: Uint8Array, rng: () => number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let at = 0;
  while (at < bytes.length) {
    const size = rng() < 0.1 ? 0 : 1 + Math.floor(rng() * 9);
    chunks.push(bytes.subarray(at, at + size));
    at += size;
  }
  return chunks;
}

test("property: SSE events and the byte limit are independent of transport partition and match the reference (seed 20261130)", () => {
  const rng = createRandom(SEED);
  let limited = 0;
  for (let i = 0; i < 3000; i++) {
    const { bytes, blocks, maxBlock } = randomStream(rng);
    const limit = maxBlock + Math.floor(rng() * 5) - 2;
    const chunks = randomPartition(bytes, rng);
    const parser = new SSEParser(limit);
    const events: SSEEvent[] = [];
    let error: unknown;
    try {
      chunks.forEach((chunk, index) =>
        events.push(...parser.feed(chunk, index === chunks.length - 1)),
      );
    } catch (caught) {
      error = caught;
    }
    const label = `stream ${JSON.stringify(new TextDecoder().decode(bytes))} limit ${limit} chunks ${chunks.map((c) => c.length).join(",")}`;
    if (maxBlock > limit) {
      limited++;
      if (!(error instanceof Error) || !error.message.includes("SSE event exceeds limit")) {
        throw new Error(`expected limit rejection for ${label}`);
      }
      continue;
    }
    if (error) throw new Error(`unexpected ${String(error)} for ${label}`);
    for (const event of events) {
      if (event.wireBytes) {
        expect(new TextDecoder().decode(event.wireBytes), label).toBe(event.wire);
      }
    }
    expect(
      events.map(({ event, id, data, wire }) => ({ event, id, data, wire })),
      label,
    ).toEqual(reference(blocks));
  }
  expect(limited).toBeGreaterThan(300);
});

test("property: EOF cannot add synthetic bytes to a full-size SSE event or drop the last delta", () => {
  for (const separator of ["\n", "\r", "\r\n"]) {
    for (const suffix of ["", separator, separator + separator]) {
      const data = '{"delta":"最后🌍"}';
      const bytes = encoder.encode(`event: result${separator}data: ${data}${suffix}`);
      for (let cut = 0; cut <= bytes.length; cut++) {
        for (const spare of [-1, 0, 1]) {
          const parser = new SSEParser(bytes.length + spare);
          const frames = [
            parser.read(bytes.subarray(0, cut)),
            parser.read(bytes.subarray(cut), true),
          ];
          const label = JSON.stringify({ separator, suffix, cut, spare });
          const events = frames.flatMap((frame) => frame.events);
          const error = frames.find((frame) => frame.error)?.error;
          if (spare < 0) {
            expect(error?.code, label).toBe("invalid_upstream");
            expect(events, label).toHaveLength(0);
          } else {
            expect(error, label).toBeUndefined();
            expect(events, label).toMatchObject([{ event: "result", data }]);
            expect(parser.bufferedBytes, label).toBe(0);
            expect(parser.incomplete, label).toBe(false);
          }
        }
      }
    }
  }
});

test("property: an oversized packet cannot pin its backing store through a preceding small valid event", () => {
  for (const limit of [64, 4096, 65536]) {
    for (const lead of ["data: ok\n\n", "event: t\ndata: ok\n\n"]) {
      const bytes = Buffer.alloc(3 * 65536, 97);
      bytes.write(lead + "data: ");
      for (const cut of [0, lead.length, 65537]) {
        const parser = new SSEParser(limit);
        const first = parser.read(bytes.subarray(0, cut));
        const last = parser.read(bytes.subarray(cut), true);
        expect(last.error?.code).toBe("invalid_upstream");
        const events = [...first.events, ...last.events];
        expect(events.map((event) => event.data)).toEqual(["ok"]);
        expect(events[0]!.wire).toBe(lead);
        expect(events[0]!.wireBytes?.buffer.byteLength ?? 0).toBeLessThanOrEqual(65536);
        expect(parser.bufferedBytes).toBe(0);
      }
    }
  }
});
