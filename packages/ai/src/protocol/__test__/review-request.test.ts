import { describe, expect, test } from "bun:test";
import { transformRequestTexts } from "../../index.ts";
import type { Operation } from "../../values/vocabulary.ts";

test("Responses request policy includes text in both forms of function-call results", async () => {
  const result = await transformRequestTexts(
    {
      input: [
        { type: "function_call_output", call_id: "call_one", output: "first" },
        {
          type: "function_call_output",
          call_id: "call_two",
          output: [{ type: "input_text", text: "second" }],
        },
      ],
    },
    "responses",
    async (text) => ({ blocked: false, text: text.toUpperCase() }),
  );

  expect(result).toEqual({
    blocked: false,
    body: {
      input: [
        { type: "function_call_output", call_id: "call_one", output: "FIRST" },
        {
          type: "function_call_output",
          call_id: "call_two",
          output: [{ type: "input_text", text: "SECOND" }],
        },
      ],
    },
  });
});

const secret = "alice@example.test";
const base64 = (value: string) => Buffer.from(value).toString("base64");
const user = (...content: unknown[]) => ({ messages: [{ role: "user", content }] });
const assistant = (fields: Record<string, unknown>) => ({
  messages: [{ role: "assistant", ...fields }],
});
const items = (...input: unknown[]) => ({ input });
const parts = (value: unknown) => ({ contents: [{ role: "user", parts: value }] });

type Location = readonly [string, Operation, (text: string) => Record<string, unknown>];
const locations: readonly Location[] = [
  ["Chat system message", "chat", (text) => ({ messages: [{ role: "system", content: text }] })],
  ["Chat text part", "chat", (text) => user({ type: "text", text })],
  ["Chat tool result", "chat", (text) => ({ messages: [{ role: "tool", content: text }] })],
  ["Chat refusal", "chat", (refusal) => assistant({ refusal })],
  [
    "Chat earlier reasoning",
    "chat",
    (text) => assistant({ content: "x", reasoning_content: text }),
  ],
  [
    "Chat inline text file",
    "chat",
    (text) => user({ type: "file", file: { file_data: `data:text/plain;base64,${base64(text)}` } }),
  ],
  ["Claude system", "messages", (system) => ({ system, messages: [] })],
  ["Claude system part", "messages", (text) => ({ system: [{ type: "text", text }] })],
  [
    "Claude tool result with a stray text field",
    "messages",
    (content) => user({ type: "tool_result", tool_use_id: "t", text: "noted", content }),
  ],
  [
    "Claude tool result part",
    "messages",
    (text) => user({ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text }] }),
  ],
  [
    "Claude text document",
    "messages",
    (data) => user({ type: "document", source: { type: "text", data } }),
  ],
  [
    "Claude base64 text document",
    "messages",
    (text) =>
      user({
        type: "document",
        source: { type: "base64", media_type: "text/plain", data: base64(text) },
      }),
  ],
  [
    "Claude content document",
    "messages",
    (text) =>
      user({ type: "document", source: { type: "content", content: [{ type: "text", text }] } }),
  ],
  [
    "Claude search result",
    "messages",
    (text) => user({ type: "search_result", title: text, content: [{ type: "text", text }] }),
  ],
  ...[undefined, null, "", 0].map((signature): Location => [
    `Claude thinking with signature ${JSON.stringify(signature)}`,
    "messages",
    (thinking: string) => assistant({ content: [{ type: "thinking", thinking, signature }] }),
  ]),
  [
    "Claude code output",
    "messages",
    (stdout) =>
      assistant({
        content: [{ type: "bash_code_execution_tool_result", content: { stdout, stderr: "" } }],
      }),
  ],
  ["Responses input", "responses", (input) => ({ input })],
  ["Responses instructions", "responses", (instructions) => ({ instructions, input: "x" })],
  [
    "Responses message",
    "responses",
    (text) => items({ role: "user", content: [{ type: "input_text", text }] }),
  ],
  [
    "Responses reasoning summary",
    "responses",
    (text) => items({ type: "reasoning", summary: [{ type: "summary_text", text }] }),
  ],
  ...["function_call_output", "local_shell_call_output", "apply_patch_call_output"].map(
    (type): Location => [
      `Responses ${type}`,
      "responses",
      (output: string) => items({ type, output }),
    ],
  ),
  [
    "Responses shell_call_output",
    "responses",
    (text) => items({ type: "shell_call_output", output: [{ stdout: text, stderr: text }] }),
  ],
  [
    "Responses inline text file",
    "responses",
    (text) =>
      items({
        role: "user",
        content: [{ type: "input_file", file_data: `data:text/csv;base64,${base64(text)}` }],
      }),
  ],
  ["Gemini part list", "gemini", (text) => parts([{ text }])],
  ["Gemini single part", "gemini", (text) => parts({ text })],
  ["Gemini single system part", "gemini", (text) => ({ system_instruction: { parts: { text } } })],
  [
    "Gemini function result",
    "gemini",
    (text) => parts([{ functionResponse: { name: "f", response: { rows: [{ text }] } } }]),
  ],
  [
    "Gemini code output",
    "gemini",
    (output) => parts([{ codeExecutionResult: { outcome: "OUTCOME_OK", output } }]),
  ],
  [
    "Gemini inline text",
    "gemini",
    (text) => parts([{ inlineData: { mimeType: "text/plain", data: base64(text) } }]),
  ],
  ["completion prompt", "completions", (prompt) => ({ prompt })],
  ["completion prompt list", "completions", (text) => ({ prompt: ["x", text] })],
  ["embedding input list", "embeddings", (text) => ({ input: [text] })],
  ["moderation part", "moderations", (text) => ({ input: [{ type: "text", text }] })],
  ["rerank query", "rerank", (query) => ({ query, documents: [] })],
  ["rerank document", "rerank", (text) => ({ query: "x", documents: [text] })],
  ["rerank document object", "rerank", (text) => ({ query: "x", documents: [{ text }] })],
  ["speech input", "speech", (input) => ({ input })],
  ["speech instructions", "speech", (instructions) => ({ input: "x", instructions })],
  ["song lyrics", "music", (lyrics) => ({ prompt: "x", lyrics })],
  ["image prompt", "images", (prompt) => ({ prompt })],
];

function readable(value: unknown): string {
  return JSON.stringify(value).replaceAll(/[A-Za-z0-9+/]{16,}={0,2}/g, (data) =>
    Buffer.from(data, "base64").toString(),
  );
}

describe("every text a provider would read is reviewed", () => {
  for (const [name, operation, build] of locations)
    test(name, async () => {
      const body = build(`mail ${secret} now`);
      expect(readable(body)).toContain(secret);
      const redacted = await transformRequestTexts(body, operation, async (text) => ({
        blocked: false,
        text: text.replaceAll(secret, "[MAIL]"),
      }));
      expect(redacted.body).toEqual(build("mail [MAIL] now"));

      const blocked = await transformRequestTexts(body, operation, async (text) => ({
        blocked: text.includes(secret),
        text,
      }));
      expect(blocked).toEqual({ blocked: true, body });

      const approved = await transformRequestTexts(body, operation, async (text) => ({
        blocked: false,
        text,
      }));
      expect(approved.body).toBe(body);
    });

  for (const [operation, body] of [
    ["completions", { prompt: [1, 2] }],
    ["embeddings", { input: [[1, 2]] }],
  ] as const)
    test(`${operation} token IDs are refused because they cannot be reviewed`, async () => {
      await expect(
        transformRequestTexts(body, operation, async (text) => ({ blocked: false, text })),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    });

  test("signed thinking, images and tool arguments reach the provider unchanged", async () => {
    const body = {
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: secret, signature: "sig" },
            { type: "tool_use", id: "t", name: "f", input: { to: secret } },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: base64(secret) },
            },
          ],
        },
      ],
    };
    const result = await transformRequestTexts(body, "messages", async () => ({
      blocked: true,
      text: "",
    }));
    expect(result).toEqual({ blocked: false, body });
  });
});
