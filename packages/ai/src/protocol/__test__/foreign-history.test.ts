import { expect, test } from "bun:test";
import { encodeResponse } from "../convert/response.ts";
import type { Completion } from "../ir/response.ts";
import { removeForeignHistory } from "../native/foreign-history.ts";

type Json = ReturnType<typeof JSON.parse>;

const anySignature = { signedThinking: false };
const claudeOnly = { signedThinking: true };
const call = { type: "call", id: "call_1", name: "read", arguments: "{}" } as const;

function answer(parts: Completion["parts"]): Completion {
  return { id: "gen_1", parts, finish: "stop", usage: undefined };
}

const signedByClaude = answer([
  { type: "reasoning", text: "plan", signature: "claude-signature" },
  { type: "text", text: "done" },
]);

test("symptom: web search blocks synthesized for a Messages client break its next native request", () => {
  const encoded: Json = encodeResponse(
    answer([
      { type: "search", id: "ws_1", query: "bun" },
      { type: "text", text: "found" },
    ]),
    "messages",
    "m",
  );
  const native = [
    { type: "server_tool_use", id: "srvtoolu_01", name: "web_search", input: { query: "q" } },
    { type: "web_search_tool_result", tool_use_id: "srvtoolu_01", content: [] },
  ];
  const body: Json = {
    messages: [
      { role: "assistant", content: encoded.content },
      { role: "assistant", content: native },
    ],
  };
  expect(encoded.content).toHaveLength(3);
  expect(removeForeignHistory(body, "messages", anySignature)).toEqual(["content.web_search"]);
  expect(body.messages).toEqual([
    { role: "assistant", content: [{ type: "text", text: "found" }] },
    { role: "assistant", content: native },
  ]);
});

test("symptom: unsigned thinking from another model is sent to an upstream that verifies signatures", () => {
  const history = () => ({
    thinking: { type: "enabled", budget_tokens: 2048 },
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan", signature: "" },
          { type: "tool_use", id: "t", name: "read", input: {} },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] },
    ],
  });
  const strictUpstream: Json = history();
  expect(removeForeignHistory(strictUpstream, "messages", claudeOnly)).toEqual([
    "reasoning_history",
    "thinking",
  ]);
  expect(strictUpstream.thinking).toBeUndefined();
  expect(strictUpstream.messages[1].content.map((part: Json) => part.type)).toEqual(["tool_use"]);

  const lenientUpstream = history();
  expect(removeForeignHistory(lenientUpstream, "messages", anySignature)).toEqual([]);
  expect(lenientUpstream).toEqual(history());
});

test("symptom: reasoning sealed by the gateway reaches native Responses and Gemini as invalid proof", () => {
  const responses: Json = encodeResponse(signedByClaude, "responses", "m");
  const nativeReasoning = { type: "reasoning", summary: [], encrypted_content: "gAAAA" };
  const input: Json = { input: [nativeReasoning, ...responses.output] };
  expect(removeForeignHistory(input, "responses", anySignature)).toEqual(["reasoning_history"]);
  expect(input.input.map((item: Json) => item.type)).toEqual(["reasoning", "message"]);
  expect(input.input[0]).toBe(nativeReasoning);

  const gemini: Json = encodeResponse(signedByClaude, "gemini", "m");
  const nativePart = { functionCall: { name: "read", args: {} }, thoughtSignature: "Cg==" };
  const contents: Json = {
    contents: [gemini.candidates[0].content, { role: "model", parts: [nativePart] }],
  };
  expect(removeForeignHistory(contents, "gemini", anySignature)).toEqual(["reasoning_history"]);
  expect(contents.contents.flatMap((content: Json) => content.parts)).toEqual([
    { text: "done" },
    nativePart,
  ]);
});

test("history produced by the same upstream is left untouched", () => {
  const claude: Json = encodeResponse(signedByClaude, "messages", "m");
  const messages = { messages: [{ role: "assistant", content: claude.content }] };
  expect(removeForeignHistory(messages, "messages", claudeOnly)).toEqual([]);
  expect(messages.messages[0]!.content).toBe(claude.content);
  const chat: Json = encodeResponse(answer([call]), "chat", "m");
  expect(removeForeignHistory({ messages: [chat.choices[0].message] }, "chat", claudeOnly)).toEqual(
    [],
  );
});
