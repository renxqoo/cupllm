import { describe, expect, test } from "bun:test";
import { conversationHistory, requestedCacheWrites, reserveTurnTokens } from "../index.ts";

type Body = Record<string, unknown>;

const user = { role: "user", content: "hi" };
const base = { model: "m", system: "be brief", messages: [user], max_tokens: 10 };
const context = (body: Body) => conversationHistory("messages", body)?.context;

describe("conversation history", () => {
  test.each<[string, Body]>([
    ["the output limit", { max_tokens: 99 }],
    ["sampling", { temperature: 0.2 }],
    ["streaming", { stream: true }],
    ["later turns", { messages: [user, { role: "assistant", content: "yo" }, user] }],
  ])("%s keeps the same context", (_name, change) => {
    expect(context({ ...base, ...change })).toBe(context(base)!);
  });

  test.each<[string, Body]>([
    ["instructions", { system: "be long" }],
    ["tools", { tools: [{ name: "t", input_schema: {} }] }],
    ["thinking", { thinking: { type: "enabled", budget_tokens: 1024 } }],
  ])("different %s are a different context", (_name, change) => {
    expect(context(base)).toBeDefined();
    expect(context({ ...base, ...change })).not.toBe(context(base)!);
  });

  test.each(["cache_control", "prompt_cache_breakpoint"])(
    "schema and tool arguments named %s keep their values without requesting cache writes",
    (field) => {
      const request = (description: string) => ({
        ...base,
        tools: [
          {
            name: "t",
            input_schema: {
              type: "object",
              properties: { [field]: { type: "string", description } },
            },
          },
        ],
        messages: [
          user,
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "a", name: "t", input: { [field]: description } }],
          },
        ],
      });
      const small = request("x");
      const large = request("中".repeat(10000));
      expect(context(small)).toBeDefined();
      expect(context(small)).not.toEqual(context(large));
      expect(conversationHistory("messages", small)!.turns[1]!.text).not.toEqual(
        conversationHistory("messages", large)!.turns[1]!.text,
      );
      expect(requestedCacheWrites(small)).toBe("none");
      expect(requestedCacheWrites(large)).toBe("none");
    },
  );

  test.each(["5m", "1h"])(
    "moving a %s cache mark between protocol fields preserves the measured context",
    (ttl) => {
      const mark = { type: "ephemeral", ttl };
      const plain = { ...base, tools: [{ name: "t", input_schema: {} }] };
      for (const body of [
        { ...plain, cache_control: mark },
        { ...plain, tools: [{ ...plain.tools[0], cache_control: mark }] },
        { ...plain, messages: [{ ...user, cache_control: mark }] },
      ]) {
        expect(requestedCacheWrites(body)).toBe(ttl === "5m" ? "5m" : "any");
        expect(context(body)).toBe(context(plain)!);
      }
    },
  );

  test("moving a cache mark leaves a turn unchanged", () => {
    const text = { type: "text", text: "hi" };
    const read = (part: Body) =>
      conversationHistory("messages", { messages: [{ role: "user", content: [part] }] })!.turns[0]!
        .text;
    expect(read({ ...text, cache_control: { type: "ephemeral" } })).toBe(read(text));
    expect(read({ ...text, text: "ho" })).not.toBe(read(text));
  });

  test("requests whose context the upstream may shorten have no history", () => {
    expect(conversationHistory("messages", { ...base, context_management: {} })).toBeUndefined();
    const responses = { input: [user] };
    expect(conversationHistory("responses", { ...responses, truncation: "auto" })).toBeUndefined();
    expect(
      conversationHistory("responses", { ...responses, truncation: "disabled" }),
    ).toBeDefined();
  });
});

test("added turns count their text and four tokens each, without the request overhead", () => {
  expect(reserveTurnTokens("chat", [user])).toBe(6);
  expect(reserveTurnTokens("chat", [user, user])).toBe(12);
  expect(reserveTurnTokens("chat", [])).toBe(0);
});
