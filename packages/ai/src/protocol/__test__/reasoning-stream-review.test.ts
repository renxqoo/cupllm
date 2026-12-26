import { expect, test } from "bun:test";
import {
  randomAnswer,
  readStreamAnswer,
  readUnaryAnswer,
  streamAnswer,
  unaryAnswer,
  type Json,
} from "../../../../../tests/support/protocol-answers.ts";
import { forEachSeed } from "../../../../../tests/support/random.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import { extractResponseText, replaceResponseText, reviewedSections } from "../review/response.ts";
import { createStreamTextReview, type TextReviewSession } from "../review/stream.ts";
import { hasConversationCompletion } from "../wire/finish.ts";
import { SSEParser, encodeSSE } from "../wire/sse.ts";

const SECRET = "SECRET";
const redact = (text: string) => text.replaceAll(SECRET, "[X]");
type Decision = { blocked: boolean; emit: string; audit: readonly unknown[] };

function openRedaction(): TextReviewSession<Decision> {
  let held = "";
  return {
    async push(text) {
      const ready = redact(held + text);
      let keep = Math.min(SECRET.length - 1, ready.length);
      while (keep > 0 && !SECRET.startsWith(ready.slice(-keep))) keep--;
      held = ready.slice(ready.length - keep);
      return { blocked: false, emit: ready.slice(0, ready.length - keep) };
    },
    async finalize() {
      const emit = held;
      held = "";
      return { blocked: false, emit, audit: [] };
    },
    isBlocked: () => false,
    cancelPending: async () => {},
    preservesTextPositions: () => false,
  };
}

function openBlock(): TextReviewSession<Decision> {
  let text = "";
  let blocked = false;
  return {
    async push(part) {
      text += part;
      blocked ||= text.includes(SECRET);
      return { blocked, emit: "" };
    },
    finalize: async () => ({ blocked, emit: "", audit: [] }),
    isBlocked: () => blocked,
    cancelPending: async () => {},
    preservesTextPositions: () => false,
  };
}

async function reviewStream(
  protocol: Protocol,
  wire: Uint8Array,
  openSession: () => TextReviewSession<Decision> = openRedaction,
) {
  const review = createStreamTextReview(protocol, openSession, {
    requestId: "request",
    model: "model",
    reasoningPath: protocol === "chat" ? ["reasoning_content"] : undefined,
  });
  const live: Uint8Array[] = [];
  let terminal = false;
  for (const { data, event } of new SSEParser().feed(wire, true)) {
    const body = data === "[DONE]" ? undefined : JSON.parse(data!);
    terminal ||= body === undefined || hasConversationCompletion(protocol, body, body.type);
    const name = event === "message" ? undefined : event;
    const chunk = body ? encodeSSE(body, name) : new TextEncoder().encode("data: [DONE]\n\n");
    const result = await review.consume(chunk, terminal);
    live.push(...result.output.map((frame) => frame.chunk));
    if (result.blocked) return { live, delivered: live, blocked: true };
  }
  const decision = await review.finalize();
  const delivered = decision.blocked ? live : [...live, ...review.prepareTerminal()];
  return { live, delivered, blocked: decision.blocked };
}

const frames = (events: readonly Json[]) =>
  Buffer.concat(events.map((event) => encodeSSE(event, event.type)));
const messageEvents = (...deltas: Json[]) => [
  { type: "message_start", message: { id: "r", content: [], usage: {} } },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "thinking", thinking: "", signature: "" },
  },
  ...deltas.map((delta) => ({ type: "content_block_delta", index: 0, delta })),
  { type: "content_block_stop", index: 0 },
];
const end = [
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
];

const protocols: readonly Protocol[] = ["chat", "responses", "messages", "gemini"];

test.each(protocols)(
  "property: a reviewed %s stream loses only the secrets in its answer and its reasoning",
  async (protocol) => {
    let thoughts = 0;
    await forEachSeed(300, async (random) => {
      const answer = randomAnswer(random, protocol);
      const { delivered } = await reviewStream(protocol, streamAnswer(random, protocol, answer));
      const expected = readUnaryAnswer(protocol, unaryAnswer(protocol, answer));
      if (expected.thought.includes(SECRET)) thoughts++;
      expect(readStreamAnswer(protocol, delivered)).toEqual({
        ...expected,
        text: redact(expected.text),
        thought: redact(expected.thought),
      });
    });
    expect(thoughts).toBeGreaterThan(20);
  },
);

test.each(protocols)(
  "a blocked %s reasoning stream delivers none of the blocked text",
  async (protocol) => {
    await forEachSeed(20, async (random) => {
      const tokens = { input: 1, cached: 0, output: 1, reasoning: 0 };
      const segments = [
        { kind: "thought" as const, text: SECRET },
        { kind: "text" as const, text: "answer" },
      ];
      const wire = streamAnswer(random, protocol, { segments, tokens, finish: "stop" });
      const { delivered, blocked } = await reviewStream(protocol, wire, openBlock);
      expect(blocked).toBe(true);
      expect(Buffer.concat(delivered).toString()).not.toContain("SEC");
    });
  },
);

test.each(protocols)(
  "symptom: a %s answer after reasoning waited for the whole stream when review was on",
  async (protocol) => {
    await forEachSeed(20, async (random) => {
      const tokens = { input: 1, cached: 0, output: 1, reasoning: 0 };
      const segments = [
        { kind: "thought" as const, text: "why" },
        { kind: "text" as const, text: "the answer" },
      ];
      const wire = streamAnswer(random, protocol, { segments, tokens, finish: "stop" });
      const { live } = await reviewStream(protocol, wire);
      const wireText = new SSEParser()
        .feed(Buffer.concat(live), true)
        .map(({ data }) => JSON.parse(data!))
        .map(
          (event) =>
            event.choices?.[0]?.delta?.content ??
            event.candidates?.[0]?.content?.parts
              ?.filter((part: Json) => !part.thought)
              .map((part: Json) => part.text ?? "")
              .join("") ??
            event.delta?.text ??
            (event.type === "response.output_text.delta" ? event.delta : ""),
        )
        .join("");
      expect(wireText).toBe("the answer");
    });
  },
);

test("edited Claude thinking loses its signature and unchanged thinking keeps it", async () => {
  const signature = { type: "signature_delta", signature: "sig-1" };
  const thinking = (text: string) => ({ type: "thinking_delta", thinking: text });
  const edited = await reviewStream(
    "messages",
    frames([...messageEvents(thinking("a SEC"), thinking("RET b"), signature), ...end]),
  );
  const wire = Buffer.concat(edited.delivered).toString();
  expect(wire).toContain("[X]");
  expect(wire).not.toContain("sig-1");

  const kept = await reviewStream(
    "messages",
    frames([...messageEvents(thinking("a "), thinking("b"), signature), ...end]),
  );
  expect(Buffer.concat(kept.live).toString()).toContain("sig-1");

  const omitted = await reviewStream("messages", frames([...messageEvents(signature), ...end]));
  expect(Buffer.concat(omitted.live).toString()).toContain("sig-1");
});

test("edited Gemini thoughts lose their signature and unchanged thoughts keep it", async () => {
  const stream = (...texts: string[]) =>
    frames([
      ...texts.map((text, index) => ({
        candidates: [
          {
            index: 0,
            content: {
              role: "model",
              parts: [
                {
                  text,
                  thought: true,
                  ...(index === texts.length - 1 ? { thoughtSignature: "sig-1" } : {}),
                },
              ],
            },
          },
        ],
      })),
      { candidates: [{ index: 0, content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
    ]);
  const edited = await reviewStream("gemini", stream("a SEC", "RET b"));
  expect(Buffer.concat(edited.delivered).toString()).not.toContain("sig-1");
  const kept = await reviewStream("gemini", stream("a ", "b"));
  expect(readStreamAnswer("gemini", kept.delivered)).toMatchObject({ thought: "a b", text: "ok" });
  expect(Buffer.concat(kept.delivered).toString()).toContain("sig-1");
});

test("a Responses reasoning stream is reviewed in its summary, its text and its final item", async () => {
  const at = { output_index: 0, item_id: "rs_0" };
  const summaries = ["one SECRET", "two"];
  const item = {
    id: "rs_0",
    type: "reasoning",
    summary: summaries.map((text) => ({ type: "summary_text", text })),
    content: [{ type: "reasoning_text", text: "raw SECRET" }],
    encrypted_content: "opaque",
  };
  const { delivered, live } = await reviewStream(
    "responses",
    frames([
      { type: "response.output_item.added", output_index: 0, item: { ...item, summary: [] } },
      ...summaries.flatMap((text, summary_index) => {
        const position = { ...at, summary_index };
        const part = { type: "summary_text", text };
        return [
          {
            type: "response.reasoning_summary_part.added",
            ...position,
            part: { ...part, text: "" },
          },
          { type: "response.reasoning_summary_text.delta", ...position, delta: text },
          { type: "response.reasoning_summary_text.done", ...position, text },
          { type: "response.reasoning_summary_part.done", ...position, part },
        ];
      }),
      { type: "response.reasoning_text.delta", ...at, content_index: 0, delta: "raw SECRET" },
      { type: "response.reasoning_text.done", ...at, content_index: 0, text: "raw SECRET" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "r", status: "completed", output: [item] } },
    ]),
  );
  expect(Buffer.concat(delivered).toString()).not.toContain(SECRET);
  const events = new SSEParser()
    .feed(Buffer.concat(delivered), true)
    .map(({ data }) => JSON.parse(data!));
  const approved = {
    ...item,
    summary: [
      { type: "summary_text", text: "one [X]" },
      { type: "summary_text", text: "two" },
    ],
    content: [{ type: "reasoning_text", text: "raw [X]" }],
  };
  expect(events.at(-1).response.output).toEqual([approved]);
  expect(events.at(-2).item).toEqual(approved);
  expect(live).toHaveLength(events.length - 1);
});

function reviewUnary(protocol: Protocol, body: Json): Json {
  const path = protocol === "chat" ? ["reasoning_content"] : undefined;
  return reviewedSections.reduce((reviewed: Json, section) => {
    const text = extractResponseText(reviewed, protocol, section, path);
    return text
      ? replaceResponseText(reviewed, protocol, section, text, redact(text), "request", path)
      : reviewed;
  }, body);
}

test.each(protocols)(
  "property: a reviewed whole %s answer loses only the secrets in its text and its reasoning",
  async (protocol) => {
    await forEachSeed(300, (random) => {
      const answer = randomAnswer(random, protocol);
      const body = unaryAnswer(protocol, answer);
      const expected = readUnaryAnswer(protocol, body);
      const reviewed = reviewUnary(protocol, body);
      const reading = readUnaryAnswer(protocol, reviewed);
      expect(reading).toEqual({
        ...expected,
        text: redact(expected.text),
        thought: redact(expected.thought),
      });
      if (protocol !== "messages") return;
      for (const [index, block] of body.content.entries())
        if (block.type === "thinking")
          expect(reviewed.content[index].signature).toBe(
            block.thinking.includes(SECRET) ? "" : "sig",
          );
    });
  },
);

test("an edited whole Gemini thought loses its signature and an unchanged one keeps it", () => {
  const part = (text: string) => ({ text, thought: true, thoughtSignature: "sig" });
  const reviewed = reviewUnary("gemini", {
    candidates: [{ index: 0, content: { role: "model", parts: [part(SECRET), part("why")] } }],
  });
  expect(reviewed.candidates[0].content.parts).toEqual([
    { text: "[X]", thought: true },
    part("why"),
  ]);
});
