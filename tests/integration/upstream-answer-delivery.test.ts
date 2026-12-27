import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chatAnswer,
  startBillingAccuracyFixture,
  type BillingAccuracyFixture,
  type Json,
} from "./billing-accuracy-fixture.ts";
import {
  chatAnswers,
  chatStreams,
  cutOffStream,
  emptyFailure,
  failedStream,
  geminiAnswers,
  geminiStreams,
  jsonAnswer,
  messagesAnswers,
  messagesStreams,
  responsesAnswers,
  responsesStreams,
  slowSseAnswer,
  sseAnswer,
  TEXT,
  type AnswerCase,
  type Reply,
} from "./upstream-answers.ts";

type Client = "chat" | "messages" | "responses" | "gemini";
type Upstream = "chat" | "messages" | "responses" | "gemini";

const models: Record<Upstream, { name: string; preset: string }> = {
  chat: { name: "deepseek-chat", preset: "deepseek" },
  messages: { name: "claude-sonnet-4-5", preset: "anthropic" },
  responses: { name: "gpt-4.1", preset: "openai" },
  gemini: { name: "gemini-2.5-flash", preset: "gemini" },
};
const spare = { name: "spare-chat", preset: "deepseek", keys: 5 };
const unreadable = { name: "unreadable-chat", preset: "deepseek" };
const limited = [1, 4].map((maxAttempts) => ({
  name: `limited-${maxAttempts}`,
  preset: "deepseek",
  keys: 6,
  maxAttempts,
}));
const reviewed = { name: "reviewed-chat", preset: "deepseek" };
const interruptions = [
  ["is cut off", cutOffStream, "stream_truncated"],
  ["fails", failedStream, "provider_stream_error"],
] as const;
const interruptedAnswers = interruptions.flatMap(([label, events, code]) =>
  [sseAnswer, slowSseAnswer].flatMap((send) =>
    (["chat", "messages"] as const).map((client) => ({
      name: `interrupted-${code}-${send.name}-${client}`.toLowerCase(),
      preset: "deepseek",
      label,
      events,
      code,
      send,
      client,
    })),
  ),
);

function clientRequest(client: Client, model: string, stream: boolean): [string, Json] {
  const messages = [{ role: "user", content: "hi" }];
  if (client === "chat")
    return [
      "/v1/chat/completions",
      {
        model,
        stream,
        max_tokens: 100,
        messages,
        ...(stream && { stream_options: { include_usage: true } }),
      },
    ];
  if (client === "messages") return ["/v1/messages", { model, stream, max_tokens: 100, messages }];
  if (client === "responses")
    return ["/v1/responses", { model, stream, max_output_tokens: 100, store: false, input: "hi" }];
  return [
    `/v1beta/models/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
    { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
  ];
}

const closings: Record<Client, RegExp> = {
  chat: /"finish_reason":"[a-z_]+"[\s\S]*data: \[DONE\]\n\n$/,
  messages: /event: message_stop\ndata: .*\n\n$/,
  responses: /event: response\.(?:completed|incomplete)\ndata: .*\n\n/,
  gemini: /"finishReason":"[A-Z_]+"/,
};
const errorFrame = /event: (?:error|response\.failed)\n|"error":\{"(?:type|code|message)"/;

let fixture: BillingAccuracyFixture;

beforeAll(async () => {
  fixture = await startBillingAccuracyFixture([
    ...Object.values(models),
    ...interruptedAnswers,
    spare,
    unreadable,
    ...limited,
    reviewed,
  ]);
}, 120_000);

afterAll(async () => fixture.stop(), 60_000);

beforeEach(() => {
  fixture.upstream.calls.length = 0;
});

async function ask(client: Client, model: string, stream: boolean, reply: Reply) {
  const customer = await fixture.seedCustomer();
  fixture.upstream.reply = reply;
  const [path, body] = clientRequest(client, model, stream);
  const response = await fixture.send(customer.rawKey, body, { path });
  return { ...customer, status: response.status, body: await response.text() };
}

async function expectDelivered(client: Client, upstream: Upstream, stream: boolean, reply: Reply) {
  const answer = await ask(client, models[upstream].name, stream, reply);
  expect(answer.body).toContain(TEXT);
  expect(answer.status).toBe(200);
  expect(fixture.upstream.calls).toHaveLength(1);
  if (stream) {
    expect(answer.body).not.toMatch(errorFrame);
    expect(answer.body).toMatch(closings[client]);
  }
  const charges = await fixture.chargesOnceSettled(answer.orgId);
  expect(charges.map(({ errorCode }) => errorCode)).toEqual([null]);
  return answer.body;
}

const clientsOf: Record<Upstream, readonly Client[]> = {
  chat: ["chat", "messages", "responses", "gemini"],
  messages: ["messages", "chat", "responses"],
  responses: ["responses"],
  gemini: ["gemini", "chat"],
};
const unary: Record<Upstream, readonly AnswerCase[]> = {
  chat: chatAnswers,
  messages: messagesAnswers,
  responses: responsesAnswers,
  gemini: geminiAnswers,
};
const streams: Record<Upstream, readonly (readonly [string, readonly Json[]])[]> = {
  chat: chatStreams,
  messages: messagesStreams,
  responses: responsesStreams,
  gemini: geminiStreams,
};

for (const upstream of Object.keys(models) as Upstream[])
  for (const client of clientsOf[upstream])
    describe(`${upstream} upstream answering a ${client} client`, () => {
      for (const [symptom, reply] of unary[upstream])
        test(`delivers the answer despite ${symptom}`, () =>
          expectDelivered(client, upstream, false, reply));
      for (const [symptom, events] of streams[upstream]) {
        test(`streams the answer despite ${symptom}`, () =>
          expectDelivered(client, upstream, true, () => sseAnswer(events)));
        if (client === clientsOf[upstream][0] || client === "chat")
          test(`streams the answer live despite ${symptom}`, () =>
            expectDelivered(client, upstream, true, () => slowSseAnswer(events)));
      }
    });

describe("adaptations", () => {
  const adaptations = () => fixture.metric("stg_gateway_upstream_output_adaptations_total");

  for (const upstream of Object.keys(models) as Upstream[])
    test(`an ordinary ${upstream} answer is not counted as adapted`, async () => {
      const before = await adaptations();
      const plain: Record<Upstream, Reply> = {
        chat: () => chatAnswer(null, { content: TEXT }),
        messages: () =>
          jsonAnswer({
            id: "m",
            type: "message",
            role: "assistant",
            model: "m",
            content: [{ type: "text", text: TEXT }],
            stop_reason: "end_turn",
            usage: { input_tokens: 5, output_tokens: 5 },
          }),
        responses: () =>
          jsonAnswer({
            id: "r",
            object: "response",
            status: "completed",
            model: "m",
            output: [
              {
                type: "message",
                id: "i",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: TEXT, annotations: [] }],
              },
            ],
            usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
          }),
        gemini: () =>
          jsonAnswer({
            candidates: [
              {
                index: 0,
                content: { role: "model", parts: [{ text: TEXT }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 },
          }),
      };
      await expectDelivered(clientsOf[upstream][0]!, upstream, false, plain[upstream]);
      expect(await adaptations()).toBe(before);
    });

  test("symptom: an answer with a damaged character was refused", async () => {
    const before = await adaptations();
    const encoded = Buffer.from(await chatAnswer(null, { content: `${TEXT}#` }).arrayBuffer());
    encoded[encoded.indexOf("#")] = 0xff;
    const body = await expectDelivered("chat", "chat", false, () => {
      return new Response(encoded, { headers: { "content-type": "application/json" } });
    });
    expect(body).toContain(`${TEXT}\ufffd`);
    expect(await adaptations()).toBe(before + 1);
  });

  test("symptom: a stream with a damaged character was cut off", async () => {
    const encoded = Buffer.from(
      await sseAnswer([
        { id: "c", choices: [{ index: 0, delta: { content: `${TEXT}#` } }] },
        { id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        "[DONE]",
      ]).arrayBuffer(),
    );
    encoded[encoded.indexOf("#")] = 0xff;
    const body = await expectDelivered("chat", "chat", true, () => {
      return new Response(encoded, { headers: { "content-type": "text/event-stream" } });
    });
    expect(body).toContain(`${TEXT}\ufffd`);
  });
});

describe("streams whose events are not whole JSON", () => {
  const frame = (content: string, reason: string | null = null) =>
    JSON.stringify({
      id: "c",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      choices: [{ index: 0, delta: { content }, finish_reason: reason }],
    });
  const before = "FIRST_PART";
  const after = "LAST_PART";
  const opening = `data: ${frame(before)}\n\n`;
  const closing = `data: ${frame(after)}\n\ndata: ${frame("", "stop")}\n\ndata: [DONE]\n\n`;
  const raw = (separator: string) =>
    `${opening}data: ${frame(`${TEXT}#}`).replace("#", separator)}\n\n${closing}`;
  const cases: readonly (readonly [string, string, string])[] = [
    [
      "events are separated by a single line break",
      [frame(before), frame(TEXT), frame(after), frame("", "stop"), "[DONE]"]
        .map((data) => `data: ${data}\n`)
        .join(""),
      TEXT,
    ],
    ["a line break inside the text is not escaped", raw("\n"), `${TEXT}\n}`],
    ["a blank line inside the text is not escaped", raw("\n\n"), `${TEXT}\n\n}`],
    ["a tab inside the text is not escaped", raw("\t"), `${TEXT}\t}`],
    [
      "one object is spread over two events",
      `${opening}data: ${frame(TEXT).slice(0, 40)}\n\ndata: ${frame(TEXT).slice(40)}\n\n${closing}`,
      TEXT,
    ],
    [
      "one object is spread over unmarked lines",
      `${opening}data: ${JSON.stringify(JSON.parse(frame(TEXT)), null, 2)}\n\n${closing}`,
      TEXT,
    ],
    [
      "objects are sent without the data prefix",
      `${[frame(before), frame(TEXT), frame(after), frame("", "stop")].join("\n")}\n`,
      TEXT,
    ],
  ];
  for (const client of ["chat", "messages"] as const)
    for (const [symptom, wire, expected] of cases)
      for (const size of [5, wire.length])
        test(`symptom: ${client} client lost text when ${symptom}, in ${size} byte reads`, async () => {
          const bytes = new TextEncoder().encode(wire);
          const body = await expectDelivered(client, "chat", true, () => {
            const parts = Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
              bytes.slice(index * size, (index + 1) * size),
            );
            return new Response(
              new ReadableStream({
                start(controller) {
                  for (const part of parts) controller.enqueue(part);
                  controller.close();
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          });
          const received = body
            .split("\n")
            .filter((line) => line.startsWith("data: {"))
            .map((line) => JSON.parse(line.slice(6)))
            .map((data) => data.choices?.[0]?.delta?.content ?? data.delta?.text ?? "")
            .join("");
          expect(received).toBe(`${before}${expected}${after}`);
        });

  test("an object that never ends costs only that object", async () => {
    const wire = `${opening}data: ${frame(TEXT).slice(0, 40)}\n\n${closing}`;
    const answer = await ask("chat", models.chat.name, true, () => {
      return new Response(wire, { headers: { "content-type": "text/event-stream" } });
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toContain(before);
    expect(answer.body).toContain(after);
    expect(answer.body).not.toMatch(errorFrame);
  });
});

describe("answers that cannot be completed", () => {
  for (const { name, label, events, code, send, client } of interruptedAnswers)
    test(`${client} client keeps the text when a ${send.name} stream ${label}`, async () => {
      const answer = await ask(client, name, true, () => send(events));
      expect(answer.status).toBe(200);
      expect(answer.body).toContain(TEXT);
      expect(answer.body).toMatch(errorFrame);
      expect(fixture.upstream.calls).toHaveLength(1);
      const [charge] = await fixture.chargesOnceSettled(answer.orgId);
      expect(charge!.errorCode).toBe(code);
      expect(BigInt(charge!.output)).toBeGreaterThan(0n);
    });

  test("symptom: a reviewed stream lost its withheld text when the upstream broke off", async () => {
    const baseUrl = await fixture.startGateway("gw-reviewed", { PII_GUARD_MODE: "redact" });
    const { rawKey, orgId } = await fixture.seedCustomer();
    const [path, body] = clientRequest("chat", reviewed.name, true);
    const broken = (content: string) => () =>
      slowSseAnswer([{ id: "c", choices: [{ index: 0, delta: { content } }] }]);
    fixture.upstream.reply = broken(TEXT);
    const kept = await (await fixture.send(rawKey, body, { path, baseUrl })).text();
    expect(kept).toContain(TEXT);
    expect(kept).toMatch(errorFrame);
    const [charge] = await fixture.chargesOnceSettled(orgId);
    expect(charge!.errorCode).toBe("stream_truncated");
    fixture.upstream.reply = broken("write to alice@example.com");
    const redacted = await (await fixture.send(rawKey, body, { path, baseUrl })).text();
    expect(redacted).toContain("write to");
    expect(redacted).not.toContain("alice@example.com");
  });

  test("an error without any answer is not reported as a success", async () => {
    const answer = await ask("chat", spare.name, false, () => jsonAnswer(emptyFailure));
    expect(answer.status).toBe(503);
    expect(await fixture.charges(answer.orgId)).toHaveLength(0);
  });
});

describe("answers in a format the gateway cannot read", () => {
  test("leave the key in service for the next request", async () => {
    const baseUrl = await fixture.startGateway("gw-format");
    const { rawKey } = await fixture.seedCustomer();
    const [path, body] = clientRequest("chat", unreadable.name, false);
    for (let round = 0; round < 3; round++) {
      fixture.upstream.reply = () => jsonAnswer("this is not JSON");
      const refused = await fixture.send(rawKey, body, { path, baseUrl });
      expect(refused.status).toBe(503);
      await refused.text();
    }
    fixture.upstream.reply = () => chatAnswer(null, { content: TEXT });
    const served = await fixture.send(rawKey, body, { path, baseUrl });
    expect(served.status).toBe(200);
    expect(await served.text()).toContain(TEXT);
  });

  for (const { name, maxAttempts } of limited)
    test(`are asked for ${maxAttempts} times when the route allows that many`, async () => {
      const answer = await ask("chat", name, false, () => jsonAnswer("this is not JSON"));
      expect(answer.status).toBe(503);
      expect(fixture.upstream.calls).toHaveLength(maxAttempts);
    });

  test("are asked for at most three times however many keys the channel has", async () => {
    const answer = await ask("chat", spare.name, false, () => jsonAnswer("this is not JSON"));
    expect(answer.status).toBe(503);
    expect(fixture.upstream.calls).toHaveLength(3);
  });
});
