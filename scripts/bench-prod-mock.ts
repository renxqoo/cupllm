import { settlementFixture } from "./bench-settlement-stream.ts";

const portArg = process.argv.find((a) => a.startsWith("--port="));
const delayArg = process.argv.find((a) => a.startsWith("--delay-ms="));
const port = portArg ? Number(portArg.slice("--port=".length)) : 19090;
const delayMs = delayArg ? Number(delayArg.slice("--delay-ms=".length)) : 0;
const { inputTokens, intervalMs, prompt } = settlementFixture(
  process.argv.find((a) => a.startsWith("--input-tokens="))?.split("=")[1],
  process.argv.find((a) => a.startsWith("--interval-ms="))?.split("=")[1],
);
const mixed = process.argv.includes("--mixed");

if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  throw new RangeError(`Invalid --port: ${portArg}`);
}
if (!Number.isFinite(delayMs) || delayMs < 0) {
  throw new RangeError(`Invalid --delay-ms: ${delayArg}`);
}

const CHAT_RESPONSE_BYTES = new TextEncoder().encode(
  JSON.stringify({
    id: "chatcmpl-bench",
    object: "chat.completion",
    created: 1735689600,
    model: "gpt-4o",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "ok" },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: 8,
      total_tokens: inputTokens + 8,
    },
  }),
);

const MODELS_RESPONSE_BYTES = new TextEncoder().encode(
  JSON.stringify({ object: "list", data: [{ id: "gpt-4o" }] }),
);

const HEALTH_RESPONSE_BYTES = new TextEncoder().encode(
  JSON.stringify({ status: "ready", delay_ms: delayMs }),
);

const JSON_HEADERS = {
  "content-type": "application/json",
  connection: "keep-alive",
} as const;

const burst = process.argv.includes("--burst");
const separateFinish = process.argv.includes("--separate-finish");
const streamFrames = Array.from("abcdefgh", (content, index) => {
  const frame = (choices: unknown[], usage?: object) =>
    "data: " +
    JSON.stringify({
      id: "chatcmpl-bench",
      object: "chat.completion.chunk",
      created: 1735689600,
      model: "gpt-4o",
      choices,
      usage,
    }) +
    "\n\n";
  const end = index === 7;
  const chunk = frame([
    {
      index: 0,
      delta: { content, ...(index === 0 ? { role: "assistant" } : {}) },
      finish_reason: end && !separateFinish ? "stop" : null,
    },
  ]);
  const trailer = end
    ? (separateFinish ? frame([{ index: 0, delta: {}, finish_reason: "stop" }]) : "") +
      frame([], {
        prompt_tokens: inputTokens,
        completion_tokens: 8,
        total_tokens: inputTokens + 8,
      }) +
      "data: [DONE]\n\n"
    : "";
  return new TextEncoder().encode(chunk + trailer);
});

let hold: ReturnType<typeof Promise.withResolvers<void>>[] | undefined;

function streamAnswer(): Response {
  const gate = hold ? Promise.withResolvers<void>() : undefined;
  if (gate) hold!.push(gate);
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index === 1 && gate) await gate.promise;
        if (index > 0) await Bun.sleep(intervalMs);
        controller.enqueue(streamFrames[index++]!);
        if (index === streamFrames.length) controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 120,
  async fetch(req: Request): Promise<Response> {
    const url = req.url;
    if (mixed && req.method === "POST" && url.endsWith("/bench/hold")) {
      if (hold) return new Response(null, { status: 409 });
      hold = [];
      return new Response(null, { status: 204 });
    }
    if (mixed && req.method === "POST" && url.endsWith("/bench/release")) {
      const waiting = hold;
      hold = undefined;
      if (!waiting) return new Response(null, { status: 409 });
      for (const [i, gate] of waiting.entries()) {
        if (!burst && i && i % 64 === 0) await Bun.sleep(4);
        gate.resolve();
      }
      return new Response(null, { status: 204 });
    }
    if (req.method === "POST" && url.includes("/chat/completions")) {
      if (mixed) {
        const body = (await req.json()) as { stream?: boolean; messages?: { content: string }[] };
        if (inputTokens !== 12 && body.messages?.[0]?.content !== prompt)
          return new Response("Incomplete prompt", { status: 400 });
        if (body.stream) return streamAnswer();
      } else if (req.body) await req.bytes();
      if (delayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
      return new Response(CHAT_RESPONSE_BYTES, { status: 200, headers: JSON_HEADERS });
    }
    if (req.method === "GET" && url.endsWith("/healthz")) {
      return new Response(HEALTH_RESPONSE_BYTES, { status: 200, headers: JSON_HEADERS });
    }
    if (req.method === "GET" && url.includes("/models")) {
      return new Response(MODELS_RESPONSE_BYTES, { status: 200, headers: JSON_HEADERS });
    }
    return new Response("Not Found", { status: 404 });
  },
});

const shutdown = async () => {
  await server.stop(true);
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
