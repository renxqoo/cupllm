import { expect, test } from "bun:test";
import { observeUnaryPlaintext } from "../../index.ts";
import type { Protocol } from "../../values/vocabulary.ts";

function countCharacters(protocol: Protocol, body: Record<string, unknown>): number {
  const stats = { asciiChars: 0, nonAsciiChars: 0, chunks: 0 };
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
