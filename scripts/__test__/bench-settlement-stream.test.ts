import { expect, test } from "bun:test";
import { forEachSeed } from "../../tests/support/random.ts";
import { readSettlementStream } from "../bench-settlement-stream.ts";

function delta(content: string) {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
}

const done = "data: [DONE]\n\n";
const answer = Array.from("abcdefgh", delta).join("");

test("property: first token and gaps follow the reads completing content events across arbitrary splits and coalescing", async () => {
  const role = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n';
  const usage = 'data: {"choices":[],"usage":{"completion_tokens":8}}\n\n';
  let wire = role + delta("");
  const ends = Array.from("abcdefgh", (text) => {
    wire += ": 计时🕓\n\n" + delta(text);
    const end = Buffer.byteLength(wire);
    wire += delta("");
    return end;
  });
  const bytes = Buffer.from(wire + usage + done);
  await forEachSeed(100, async (random, seed) => {
    const cuts: number[] = [];
    let offset = 0;
    while (offset < bytes.length) {
      const size = seed === 1 ? bytes.length : seed === 2 ? 1 : random.int(1, 240);
      offset = Math.min(offset + size, bytes.length);
      cuts.push(offset);
    }
    let index = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(bytes.subarray(cuts[index - 1] ?? 0, cuts[index]));
          if (++index === cuts.length) controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const arrivals = ends.map((end) => 125 * (1 + cuts.findIndex((cut) => cut >= end)));
    const result = await readSettlementStream(body, 40, () => 40 + index / 8);
    expect(result).toEqual({
      firstTokenUs: arrivals[0]!,
      lastToDoneUs: cuts.length * 125 - arrivals.at(-1)!,
      doneToEofUs: 0,
      intervalsUs: arrivals.slice(1).map((t, i) => t - arrivals[i]!),
    });
    expect(body.locked).toBe(false);
  });
});

test.each([
  ["missing terminator", answer],
  ["missing content", delta("a") + done],
  ["collapsed content events", delta("abcdefgh") + done],
  ["data after terminator", answer + done + delta("")],
  ["duplicate terminator", answer + done + done],
])("SSE timing rejects %s", async (_, wire) => {
  const body = new Response(wire).body;
  await expect(readSettlementStream(body, 0)).rejects.toThrow("Incomplete stream");
});

test("an out-of-order content event cancels the remaining stream and releases the reader", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(Buffer.from(delta("b")));
      },
      pull(controller) {
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  await expect(readSettlementStream(body, 0)).rejects.toThrow("unexpected content");
  expect(cancelled).toBe(true);
  expect(body.locked).toBe(false);
});

test("property: a fragmented first token unlocks the next clients before the stream finishes", async () => {
  const wire = Buffer.from('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n' + delta("a"));
  await forEachSeed(40, async (random) => {
    const split = random.int(1, wire.length - 1);
    const events: string[] = [];
    let step = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (step === 0) controller.enqueue(wire.subarray(0, split));
          else if (step === 1) {
            events.push("content");
            controller.enqueue(wire.subarray(split));
          } else {
            events.push("rest");
            controller.enqueue(Buffer.from(answer.slice(delta("a").length) + done));
            controller.close();
          }
          step++;
        },
      },
      { highWaterMark: 0 },
    );
    await readSettlementStream(
      body,
      0,
      () => step,
      () => events.push("ready"),
    );
    expect(events).toEqual(["content", "ready", "rest"]);
  });
});

test("property: holding all HTTP slots must fail before the control requests are starved", async () => {
  await forEachSeed(5, async (random) => {
    const streams = random.int(4, 32);
    const nodes = random.int(1, 4);
    const proc = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "scripts/bench-settlement.ts",
        "--mode=stream",
        "--hold-ms=10",
        "--nodes=" + nodes,
        "--concurrency=" + streams,
        "dist/gateway/main.js",
      ],
      {
        env: {
          ...process.env,
          BUN_CONFIG_MAX_HTTP_REQUESTS: String(streams),
          PG_TOOLS_DIRECTORY: "/missing-benchmark-tools",
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const result = await new Response(proc.stderr).text();
    expect(await proc.exited).not.toBe(0);
    expect(result).toContain("BUN_CONFIG_MAX_HTTP_REQUESTS must be at least " + (streams + 1));
  });
});

test("property: the client distinguishes last content, completion and EOF stalls", async () => {
  await forEachSeed(30, async (random) => {
    const latency = random.int(1, 80),
      terminal = random.int(100, 500),
      eof = random.int(1, 80);
    const chunks = [answer.slice(0, -delta("h").length), delta("h"), done];
    let step = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (step === chunks.length) {
            step++;
            controller.close();
            return;
          }
          controller.enqueue(Buffer.from(chunks[step++]!));
        },
      },
      { highWaterMark: 0 },
    );
    const arrivals = [0, 1, 1 + latency, 1 + latency + terminal, 1 + latency + terminal + eof];
    const measured = await readSettlementStream(body, 0, () => arrivals[step]!);
    expect(measured.intervalsUs).toEqual([0, 0, 0, 0, 0, 0, latency * 1000]);
    expect(measured.lastToDoneUs).toBe(terminal * 1000);
    expect(measured.doneToEofUs).toBe(eof * 1000);
  });
});
