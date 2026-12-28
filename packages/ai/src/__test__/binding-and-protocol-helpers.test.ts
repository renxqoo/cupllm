import { expect, test } from "bun:test";
import {
  bindingExtractsHostedTool,
  bindingUsesSharedConversion,
  compileProviderBinding,
} from "../binding.ts";
import {
  parseGeminiActionPath,
  parseGeminiCountTokensModel,
  type DeclarativeProvider,
} from "../index.ts";
import { capKnownOutput } from "../provider/request.ts";
import { isImageOperation } from "../values/vocabulary.ts";

function makeDeclarativeProvider(
  overrides: Partial<DeclarativeProvider["config"]> = {},
): DeclarativeProvider {
  return {
    name: "fixture",
    version: "1.0.0",
    config: {
      base_dialect: "openai_chat",
      usage_dialect: "openai",
      auth: { scheme: "bearer" },
      endpoints: { chat: { path: "/v1/chat/completions" } },
      ...overrides,
    },
  };
}

test("bindingExtractsHostedTool and bindingUsesSharedConversion classify capabilities", () => {
  const anthropic = compileProviderBinding(
    makeDeclarativeProvider({
      base_dialect: "anthropic_messages",
      usage_dialect: "anthropic",
      endpoints: { messages: { path: "/v1/messages" } },
    }),
    {
      baseUrl: "https://api.example.test",
      upstreamModel: "m1",
      channelAdapterConfig: undefined,
      routeAdapterOverrides: undefined,
      requestPolicy: undefined,
    },
  );
  expect(bindingExtractsHostedTool(anthropic, "chat", "web_search_calls", false)).toBe(true);
  expect(bindingExtractsHostedTool(anthropic, "chat", "file_search_calls", false)).toBe(false);
  expect(bindingUsesSharedConversion(anthropic, "chat", false)).toBe(true);
  expect(bindingUsesSharedConversion(anthropic, "messages", false)).toBe(false);

  const openaiPartitioned = compileProviderBinding(
    makeDeclarativeProvider({
      base_dialect: "openai_responses",
      usage_dialect: "openai",
      endpoints: { responses: { path: "/v1/responses" } },
      usage_cache_partition: {
        hit_field: "input_tokens_details.cached_tokens",
        writes: { total_fields: ["input_tokens_details.cache_write_tokens"] },
      },
    }),
    {
      baseUrl: "https://api.example.test",
      upstreamModel: "m1",
      channelAdapterConfig: undefined,
      routeAdapterOverrides: undefined,
      requestPolicy: undefined,
    },
  );
  expect(bindingExtractsHostedTool(openaiPartitioned, "responses", "file_search_calls", true)).toBe(
    true,
  );

  const openaiPlain = compileProviderBinding(makeDeclarativeProvider(), {
    baseUrl: "https://api.example.test",
    upstreamModel: "m1",
    channelAdapterConfig: undefined,
    routeAdapterOverrides: undefined,
    requestPolicy: undefined,
  });
  expect(bindingExtractsHostedTool(openaiPlain, "chat", "web_search_calls", false)).toBe(false);
});

test("parseGeminiActionPath and parseGeminiCountTokensModel decode valid actions and reject malformed input", () => {
  expect(parseGeminiActionPath("model-a:generateContent")).toEqual({
    model: "model-a",
    stream: false,
  });
  expect(parseGeminiActionPath("ns%2Fmodel-b:thinking:streamGenerateContent")).toEqual({
    model: "ns/model-b:thinking",
    stream: true,
  });
  expect(parseGeminiActionPath(":generateContent")).toBeNull();
  expect(parseGeminiActionPath("model-a:unknown")).toBeNull();
  expect(parseGeminiActionPath("%E0%A4%A:generateContent")).toBeNull();

  expect(parseGeminiCountTokensModel("ns%2Fmodel-c:countTokens")).toBe("ns/model-c");
  expect(parseGeminiCountTokensModel("model-c:generateContent")).toBeNull();
  expect(parseGeminiCountTokensModel("%ZZ:countTokens")).toBeNull();
});

test("isImageOperation recognizes generation and edits only", () => {
  expect(isImageOperation("images")).toBe(true);
  expect(isImageOperation("image_edits")).toBe(true);
  expect(isImageOperation("chat")).toBe(false);
});

test("symptom: capKnownOutput treats explicit null max_completion_tokens or maxOutputTokens as present and inflates smaller output limits to bound", () => {
  const chatWithNullCompletion: Record<string, unknown> = {
    max_tokens: 200,
    max_completion_tokens: null,
  };
  capKnownOutput(chatWithNullCompletion, "chat", 1000);
  expect(chatWithNullCompletion).toEqual({ max_tokens: 200 });
  expect("max_completion_tokens" in chatWithNullCompletion).toBe(false);

  const chatCappedWithNullCompletion: Record<string, unknown> = {
    max_tokens: 2500,
    max_completion_tokens: null,
  };
  capKnownOutput(chatCappedWithNullCompletion, "chat", 1000);
  expect(chatCappedWithNullCompletion).toEqual({ max_tokens: 1000 });
  expect("max_completion_tokens" in chatCappedWithNullCompletion).toBe(false);

  const chatWithNullMaxTokens: Record<string, unknown> = {
    max_tokens: null,
    max_completion_tokens: 200,
  };
  capKnownOutput(chatWithNullMaxTokens, "chat", 1000);
  expect(chatWithNullMaxTokens).toEqual({ max_completion_tokens: 200 });
  expect("max_tokens" in chatWithNullMaxTokens).toBe(false);

  const chatBothNull: Record<string, unknown> = {
    max_tokens: null,
    max_completion_tokens: null,
  };
  capKnownOutput(chatBothNull, "chat", 1000);
  expect(chatBothNull).toEqual({ max_completion_tokens: 1000 });
  expect("max_tokens" in chatBothNull).toBe(false);

  const geminiSnakeWithNullCamel: Record<string, unknown> = {
    generationConfig: {
      max_output_tokens: 200,
      maxOutputTokens: null,
    },
  };
  capKnownOutput(geminiSnakeWithNullCamel, "gemini", 1000);
  expect(geminiSnakeWithNullCamel).toEqual({
    generationConfig: { max_output_tokens: 200 },
  });
  expect(
    "maxOutputTokens" in (geminiSnakeWithNullCamel.generationConfig as Record<string, unknown>),
  ).toBe(false);
});
