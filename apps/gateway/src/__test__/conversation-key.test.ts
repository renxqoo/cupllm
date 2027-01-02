import { conversationSeed } from "@gateway/ai";
import type { Operation } from "@gateway/ai/values";
import { describe, expect, test } from "bun:test";
import { GatewayRouter, parseRoutingExtensions } from "../routing.ts";
import {
  resolveNominalPrimaryCandidate,
  selectDispatchCandidates,
} from "../inference/candidates.ts";
import { makeGatewayUnitFixture } from "./test-fixture.ts";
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

test("property: only a choice between healthy keys needs a conversation identity", () => {
  const model = makeModel("m");
  const keys = [makeKey("a", "ch"), makeKey("b", "ch"), makeKey("c", "ch", { enabled: false })];
  const route = makeRoute({ id: "r", model, channelId: "ch", channelName: "ch", keys });
  const router = new GatewayRouter({ now: () => 1_000 });
  router.recordKeyRateLimit("a", 1_000);
  router.recordKeyRateLimit("b", 2_000);
  for (const [nowMs, expected] of [
    [1_000, 0],
    [2_000, 1],
    [3_000, 2],
  ] as const) {
    let read = false;
    const candidates = router.selectCandidatesForModel({
      model,
      routes: [route],
      strategy: "priority",
      providerPrefs: undefined,
      nowMs,
      get conversation() {
        read = true;
        return "stable";
      },
    });
    expect(candidates).toHaveLength(expected);
    expect(read).toBe(expected > 1);
  }
});

test.each([true, false])(
  "property: a single-key primary preserves fallback key affinity (enabled=%s)",
  (enabled) => {
    const fx = makeGatewayUnitFixture({ upstreamBaseUrl: "http://127.0.0.1:1" });
    try {
      const fallback = makeModel("fallback");
      const route = makeRoute({
        id: "fallback",
        model: fallback,
        channelId: "ch",
        channelName: "backup",
        keys: [makeKey("a", "ch"), makeKey("b", "ch")],
      });
      const snapshot = {
        ...fx.snapshot,
        settings: { ...fx.snapshot.settings, sessionKeyAffinityEnabled: enabled },
        modelsByPublicId: new Map(fx.snapshot.modelsByPublicId).set(fallback.publicId, fallback),
        routesByModelId: new Map(fx.snapshot.routesByModelId).set(fallback.id, [route]),
      };
      const routing = parseRoutingExtensions(
        fx.model.publicId,
        { models: [fallback.publicId] },
        snapshot.modelsByPublicId,
      );
      const firstBackupKeys = new Set<string>();
      for (const text of ["one", "two", "three", "four"]) {
        const candidates = selectDispatchCandidates({
          snapshot,
          routing,
          primaryModel: fx.model,
          router: fx.deps.router,
          apiKey: fx.apiKeyRecord,
          service: undefined,
          filePin: undefined,
          operation: "chat",
          isStream: false,
          body: {
            messages: [
              { role: "user", content: "first" },
              { role: "assistant", content: "reply" },
              { role: "user", content: text },
            ],
          },
        });
        expect(candidates.map((c) => c.model.id)).toEqual([fx.model.id, fallback.id, fallback.id]);
        firstBackupKeys.add(candidates[1]!.channelKey.id);
      }
      expect(firstBackupKeys.size).toBe(enabled ? 1 : 2);
    } finally {
      fx.close();
    }
  },
);

test.each(["priority", "latency", "throughput", "cost"] as const)(
  "property: %s routing preserves the live first choice unless a nominal primary is cooling down",
  (strategy) => {
    const fx = makeGatewayUnitFixture({
      upstreamBaseUrl: "http://127.0.0.1:1",
      secondUpstreamBaseUrl: "http://127.0.0.1:2",
    });
    try {
      const { snapshot, model } = fx;
      const routes = snapshot.routesByModelId.get(model.id)!;
      const primary = routes[0]!;
      const backup = routes[1]!;
      const router = new GatewayRouter({ now: () => 1_000 });
      router.recordChannelSuccess(primary.channelId, 100, 1, 1_000);
      router.recordChannelSuccess(backup.channelId, 1, 100, 1_000);
      const routing = parseRoutingExtensions(
        model.publicId,
        {},
        snapshot.modelsByPublicId,
        strategy,
      );
      for (const cooling of [false, true]) {
        if (cooling) router.recordKeyRateLimit(primary.channel.keys[0]!.id);
        const candidates = router.selectCandidatesForModel({
          model,
          routes,
          strategy,
          providerPrefs: undefined,
          pricingPlan: snapshot.pricingPlan,
          currencyDecimals: snapshot.currencyDecimals,
        });
        const live =
          cooling || strategy === "latency" || strategy === "throughput" ? backup : primary;
        expect(candidates[0]!.route).toBe(live);
        const input = {
          snapshot,
          router,
          primaryModel: model,
          operation: "chat" as const,
          isStream: false,
          routing,
          candidates,
        };
        expect(resolveNominalPrimaryCandidate({ ...input, filePin: undefined }).route).toBe(
          cooling ? primary : live,
        );
        const filePin = {
          channelId: backup.channelId,
          channelKeyId: backup.channel.keys[0]!.id,
          inputTokens: 100,
        };
        const pinned = candidates.filter(
          (candidate) => candidate.channelKey.id === filePin.channelKeyId,
        );
        expect(
          resolveNominalPrimaryCandidate({ ...input, candidates: pinned, filePin }).route,
        ).toBe(backup);
      }
    } finally {
      fx.close();
    }
  },
);
