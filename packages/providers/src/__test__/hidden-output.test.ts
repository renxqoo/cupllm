import { expect, test } from "bun:test";
import { compileProviderBinding, hidesNoOutput } from "@gateway/ai";
import type { Operation } from "@gateway/ai/values";
import { resolveChannelProvider } from "../index.ts";

type Body = Record<string, unknown>;

function visible(
  preset: string,
  upstreamModel: string,
  operation: Operation,
  body: Body,
  channelAdapterConfig?: Parameters<typeof compileProviderBinding>[1]["channelAdapterConfig"],
) {
  const provider = resolveChannelProvider(preset, undefined)!.provider;
  const binding = compileProviderBinding(provider, {
    baseUrl: "https://upstream.example",
    upstreamModel,
    channelAdapterConfig,
    routeAdapterOverrides: undefined,
    requestPolicy: undefined,
  });
  return hidesNoOutput(binding, operation, true, body);
}

const cases: readonly (readonly [string, string, string, Operation, Body, boolean])[] = [
  ["a model without thinking", "openai", "gpt-4.1", "chat", {}, true],
  ["a model with no profile", "openai", "new-model", "chat", {}, false],
  ["a model that thinks unless told not to", "deepseek", "deepseek-chat", "chat", {}, false],
  [
    "the same model with thinking disabled",
    "deepseek",
    "deepseek-chat",
    "chat",
    { thinking: { type: "disabled" } },
    true,
  ],
  [
    "a model that cannot stop thinking",
    "deepseek",
    "deepseek-reasoner",
    "chat",
    { thinking: { type: "disabled" } },
    false,
  ],
  ["Claude thinking left off", "anthropic", "claude-haiku-4-5", "messages", {}, true],
  [
    "Claude thinking turned on",
    "anthropic",
    "claude-haiku-4-5",
    "messages",
    { thinking: { type: "enabled", budget_tokens: 1_024 } },
    false,
  ],
  [
    "an effort sent to Claude from Chat",
    "anthropic",
    "claude-haiku-4-5",
    "chat",
    { reasoning_effort: "low" },
    false,
  ],
  [
    "contradicting thinking controls",
    "deepseek",
    "deepseek-chat",
    "chat",
    { thinking: { type: "disabled" }, reasoning_effort: "high" },
    false,
  ],
];

test.each(cases)("%s", (_name, preset, model, operation, body, expected) => {
  expect(visible(preset, model, operation, body)).toBe(expected);
});

test("a channel that rewrites thinking parameters may hide output", () => {
  const rewrite = {
    request_transforms: [
      { op: "set_default" as const, path: "thinking", value: { type: "enabled" } },
    ],
  };
  expect(visible("anthropic", "claude-haiku-4-5", "messages", {}, rewrite)).toBe(false);
});
