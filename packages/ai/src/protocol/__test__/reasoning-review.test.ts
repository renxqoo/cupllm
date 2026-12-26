import { expect, test } from "bun:test";
import { extractResponseText, replaceResponseText, reviewedSections } from "../review/response.ts";
import { createStreamTextReview } from "../review/stream.ts";

const SECRET = "alice@example.test";
const redact = (text: string) => text.replaceAll(SECRET, "[REDACTED]");
const detail = (text: string) => ({ type: "reasoning.text", text, signature: "sig" });
const thinking = (text: string) => ({ type: "thinking", thinking: text, signature: "sig" });

type Message = Record<string, unknown>;

const leaks: readonly (readonly [string, Message])[] = [
  ["reasoning", { reasoning: SECRET }],
  ["reasoning_content", { reasoning_content: SECRET }],
  ["both fields", { reasoning: SECRET, reasoning_content: SECRET }],
  [
    "reasoning_details beside reasoning",
    { reasoning: SECRET, reasoning_details: [detail(SECRET)] },
  ],
  ["reasoning_details alone", { reasoning_details: [detail(SECRET)] }],
  [
    "reasoning_details that differ from reasoning",
    { reasoning: "clean", reasoning_details: [detail(SECRET)] },
  ],
  ["a reasoning summary alone", { reasoning_details: [{ type: "x", summary: SECRET }] }],
  ["thinking_blocks alone", { thinking_blocks: [thinking(SECRET)] }],
];

function reviewUnary(message: Message): string {
  const body = {
    choices: [{ index: 0, message: { role: "assistant", content: "hi", ...message } }],
  };
  const reviewed = reviewedSections.reduce((current: Message, section) => {
    const source = extractResponseText(current, "chat", section);
    const approved = redact(source);
    return source === approved
      ? current
      : replaceResponseText(current, "chat", section, source, approved, "request");
  }, body);
  return JSON.stringify(reviewed);
}

async function reviewStream(message: Message): Promise<string> {
  const stream = createStreamTextReview(
    "chat",
    () => ({
      push: async (text: string) => ({ blocked: false, emit: redact(text) }),
      finalize: async () => ({ blocked: false, emit: "", audit: [] }),
      isBlocked: () => false,
      cancelPending: async () => {},
      preservesTextPositions: () => false,
    }),
    { requestId: "request", model: "model" },
  );
  const frames = [
    { choices: [{ index: 0, delta: { ...message, content: "hi" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  const output: Uint8Array[] = [];
  for (const [index, frame] of frames.entries()) {
    const chunk = new TextEncoder().encode(`data: ${JSON.stringify({ id: "c", ...frame })}\n\n`);
    const { output: reviewed } = await stream.consume(chunk, index === 1);
    output.push(...reviewed.map((entry) => entry.chunk));
  }
  await stream.finalize();
  return Buffer.concat([...output, ...stream.prepareTerminal()]).toString();
}

test.each(leaks)("symptom: %s reached the client without review", async (_name, message) => {
  for (const delivered of [reviewUnary(message), await reviewStream(message)]) {
    expect(delivered).not.toContain(SECRET);
    expect(delivered).toContain("hi");
  }
});

test.each([
  ["reasoning_details", { reasoning: "why", reasoning_details: [detail("why")] }],
  ["encrypted reasoning_details", { reasoning_details: [{ type: "encrypted", data: "blob" }] }],
  ["thinking_blocks", { reasoning_content: "why", thinking_blocks: [thinking("why")] }],
])("approved reasoning keeps its %s for the next turn", async (_name, message) => {
  const [structured] = Object.entries(message).filter(([, value]) => Array.isArray(value));
  const expected = JSON.stringify(Object.fromEntries([structured!])).slice(1, -1);
  expect(reviewUnary(message)).toContain(expected);
  expect(await reviewStream(message)).toContain(expected);
});
