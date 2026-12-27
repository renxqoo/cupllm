import { conversationSeed } from "@gateway/ai";
import type { Operation } from "@gateway/ai/values";
import { describe, expect, test } from "bun:test";
import { GatewayRouter } from "../routing.ts";
import { makeKey, makeModel, makeRoute } from "./routing-fixture.ts";

const marked = (text: string) => ({ type: "text", text, cache_control: { type: "ephemeral" } });

describe("conversation seed", () => {
  test.each([
    [
      "messages",
      { system: "s", messages: [{ role: "user", content: [marked("first")] }] },
      {
        system: "s",
        messages: [
          { role: "user", content: [{ type: "text", text: "first" }] },
          { role: "assistant", content: "answer" },
          { role: "user", content: [marked("second")] },
        ],
      },
    ],
    [
      "chat",
      {
        messages: [
          { role: "system", content: "s" },
          { role: "user", content: "first" },
          { role: "assistant", content: "answer" },
        ],
      },
      {
        messages: [
          { role: "system", content: "s" },
          { role: "user", content: "first" },
          { role: "assistant", content: "answer" },
          { role: "user", content: "second" },
        ],
      },
    ],
    [
      "gemini",
      {
        contents: [
          { role: "user", parts: [{ text: "first" }] },
          { role: "model", parts: [] },
        ],
      },
      {
        contents: [
          { role: "user", parts: [{ text: "first" }] },
          { role: "model", parts: [] },
          { role: "user", parts: [{ text: "second" }] },
        ],
      },
    ],
    [
      "responses",
      {
        input: [
          { role: "user", content: "first" },
          { type: "function_call", name: "f" },
        ],
      },
      {
        input: [
          { role: "user", content: "first" },
          { type: "function_call", name: "f" },
          { type: "function_call_output", output: "x" },
        ],
      },
    ],
  ] satisfies [Operation, Record<string, unknown>, Record<string, unknown>][])(
    "stays the same through later %s turns",
    (operation, early, late) => {
      const seed = conversationSeed(operation, early);
      expect(seed).toBeString();
      expect(conversationSeed(operation, late)).toBe(seed!);
    },
  );

  test("tells conversations apart and leaves one-off requests unpinned", () => {
    const history = (first: string) => ({
      messages: [
        { role: "user", content: first },
        { role: "assistant", content: "answer" },
      ],
    });
    expect(conversationSeed("chat", history("a"))).not.toBe(conversationSeed("chat", history("b")));
    expect(conversationSeed("chat", { messages: [{ role: "user", content: "hi" }] })).toBe(
      undefined,
    );
    expect(conversationSeed("embeddings", { input: "hi" })).toBe(undefined);
  });
});

describe("channel key of a conversation", () => {
  function setup(weights: readonly number[]) {
    let nowMs = 1_000_000;
    const model = makeModel("gpt-4o");
    const route = makeRoute({
      id: "r",
      model,
      channelId: "ch",
      channelName: "ch",
      keys: weights.map((weight, index) => makeKey(`k${index}`, "ch", { weight })),
    });
    const router = new GatewayRouter({ now: () => nowMs });
    const keys = (conversation?: string) =>
      router
        .selectCandidatesForModel({
          model,
          routes: [route],
          operation: "chat",
          strategy: "priority",
          providerPrefs: undefined,
          conversation,
        })
        .map(({ channelKey }) => channelKey.id);
    return { router, keys, advance: (ms: number) => (nowMs += ms) };
  }

  test("symptom: every turn of a conversation went to another key and paid to write the cache again", () => {
    const { router, keys, advance } = setup([100, 100, 100, 100]);
    const order = keys("conversation-1");
    for (let turn = 0; turn < 4; turn++) expect(keys("conversation-1")).toEqual(order);

    router.recordKeyRateLimit(order[0]!, 5_000);
    expect(keys("conversation-1")).toEqual(order.slice(1));
    advance(60_000);
    expect(keys("conversation-1")).toEqual(order);
    expect(new Set([0, 1, 2, 3].map(() => keys()[0]))).toEqual(new Set(["k0", "k1", "k2", "k3"]));
  });

  test("conversations spread over the keys in proportion to their weight", () => {
    const { keys } = setup([300, 100]);
    let heavy = 0;
    for (let index = 0; index < 4_000; index++)
      if (keys(`conversation-${index}`)[0] === "k0") heavy++;
    expect(heavy / 4_000).toBeGreaterThan(0.72);
    expect(heavy / 4_000).toBeLessThan(0.78);
  });
});
