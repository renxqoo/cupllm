import { expect, test } from "bun:test";
import { emptyPlaintextStats, observeUnaryPlaintext } from "../../index.ts";
import type { Protocol } from "../../values/vocabulary.ts";

function countCharacters(protocol: Protocol, body: Record<string, unknown>): number {
  const stats = emptyPlaintextStats();
  observeUnaryPlaintext(stats, protocol, body);
  return stats.asciiChars + stats.nonAsciiChars;
}

const answer = "x".repeat(100);
const responsesText = { type: "message", content: [{ type: "output_text", text: answer }] };

const cases: readonly (readonly [string, Protocol, Record<string, unknown>, number])[] = [
  [
    "Responses text after a web search",
    "responses",
    { output: [{ type: "web_search_call", id: "ws" }, responsesText] },
    100,
  ],
  [
    "Responses text after a reasoning summary",
    "responses",
    {
      output: [
        { type: "reasoning", summary: [{ type: "summary_text", text: "plan" }] },
        responsesText,
      ],
    },
    104,
  ],
  [
    "a Responses refusal and custom tool input",
    "responses",
    {
      output: [
        { type: "message", content: [{ type: "refusal", refusal: "no" }] },
        { type: "custom_tool_call", name: "run", input: "ls -la" },
      ],
    },
    11,
  ],
  [
    "Claude text after a server tool result",
    "messages",
    {
      content: [
        { type: "server_tool_use", name: "web_search", input: { query: "a" } },
        { type: "web_search_tool_result", content: [] },
        { type: "text", text: answer, citations: [] },
      ],
    },
    123,
  ],
  [
    "Gemini text beside an image, a signature and code",
    "gemini",
    {
      candidates: [
        {
          content: {
            parts: [
              { inlineData: { mimeType: "image/png", data: "AAAA" } },
              { executableCode: { language: "PYTHON", code: "print(1)" } },
              { text: answer, thoughtSignature: "s" },
            ],
          },
        },
      ],
    },
    108,
  ],
  [
    "a Chat transcript and the choices after it",
    "chat",
    {
      choices: [
        { message: { content: null, audio: { transcript: "hello" } } },
        { message: { content: answer } },
      ],
    },
    105,
  ],
];

test.each(cases)("symptom: %s was billed as no output", (_name, protocol, body, expected) => {
  expect(countCharacters(protocol, body)).toBe(expected);
});

function unaryParts(protocol: Protocol, values: string[]) {
  const content = values.map((text) => ({ type: "text", text }));
  if (protocol === "chat") return { choices: [{ message: { content } }] };
  if (protocol === "messages") return { content };
  if (protocol === "gemini")
    return { candidates: [{ content: { parts: values.map((text) => ({ text })) } }] };
  return {
    output: [{ type: "message", content: values.map((text) => ({ type: "output_text", text })) }],
  };
}

test.each(["chat", "responses", "messages", "gemini"] as const)(
  "property: adjacent unary %s text fragments preserve the same letter and surrogate costs",
  (protocol) => {
    const sample = "abcdefghi🌍7中a";
    for (let cut = 1; cut < sample.length; cut++) {
      const stats = emptyPlaintextStats();
      observeUnaryPlaintext(
        stats,
        protocol,
        unaryParts(protocol, [sample.slice(0, cut), "", sample.slice(cut)]),
      );
      expect(stats, `cut ${cut}`).toMatchObject({
        asciiChars: 11,
        nonAsciiChars: 3,
        reservedTokens: 15.25,
      });
    }
  },
);

test("unary candidates, thoughts and tool boundaries cannot join unrelated text", () => {
  const stats = emptyPlaintextStats();
  observeUnaryPlaintext(stats, "gemini", {
    candidates: [
      {
        content: {
          parts: [
            { text: "a" },
            { text: "b", thought: true },
            { text: "c" },
            { functionCall: { name: "d", args: {} } },
            { text: "e" },
          ],
        },
      },
      { content: { parts: [{ text: "f" }] } },
    ],
  });
  expect(stats).toMatchObject({ asciiChars: 8, reservedTokens: 11 });
});

test("unary Responses reasoning, summary, refusal and tool arguments keep separate bounds", () => {
  const stats = emptyPlaintextStats();
  observeUnaryPlaintext(stats, "responses", {
    output: [
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "a" }],
        content: [{ type: "reasoning_text", text: "b" }],
      },
      {
        type: "message",
        content: [
          { type: "output_text", text: "c" },
          { type: "refusal", refusal: "d" },
          { type: "output_text", text: "e" },
        ],
      },
      { type: "custom_tool_call", name: "f", input: "g" },
    ],
  });
  expect(stats).toMatchObject({ asciiChars: 7, reservedTokens: 10.5 });
});
