import { describe, expect, test } from "bun:test";
import { compileProviderBinding, prepareUpstreamRequest, type RequestSigner } from "@gateway/ai";
import type { Operation } from "@gateway/ai/values";
import { providerNameSchema } from "@gateway/contracts";
import {
  PROVIDER_PRESETS,
  getProviderPreset,
  hasProviderPreset,
  listProviderPresets,
  resolveChannelProvider,
} from "../index.ts";

const EXPECTED_KEYS = [
  "openai",
  "anthropic",
  "gemini",
  "xai",
  "mistral",
  "azure",
  "bedrock",
  "vertex",
  "vertex_anthropic",
  "deepseek",
  "deepseek_anthropic",
  "qwen",
  "zhipu",
  "moonshot",
  "minimax",
  "volcengine",
  "siliconflow",
  "baichuan",
  "stepfun",
  "openrouter",
  "groq",
  "together",
  "fireworks",
  "cohere",
  "perplexity",
  "cerebras",
  "sambanova",
  "novita",
  "nvidia",
  "huggingface",
  "ollama",
  "openai_compatible",
  "http_api",
];

const testSigner: RequestSigner = {
  staticHeader(auth) {
    if (auth.scheme === "bearer") {
      return { name: "authorization", value: "Bearer test-api-key", valid: true };
    }
    return {
      name: auth.header_name.toLowerCase(),
      value: `${auth.prefix ?? ""}test-api-key`,
      valid: true,
    };
  },
  async sign(auth, request) {
    if (auth.scheme === "azure_key") {
      request.headers.set("api-key", "test-azure-key");
      if (!request.url.searchParams.has("api-version"))
        request.url.searchParams.set("api-version", auth.default_api_version ?? "2024-10-21");
      return;
    }
    if (auth.scheme === "aws_sigv4") {
      request.headers.set(
        "authorization",
        "AWS4-HMAC-SHA256 Credential=test/20261221/us-east-1/bedrock/aws4_request",
      );
      request.headers.set("x-amz-date", "20261221T000000Z");
      return;
    }
    if (auth.scheme === "gcp_vertex_oauth") {
      request.headers.set("authorization", "Bearer test-gcp-token");
      return;
    }
    request.headers.set("authorization", "Bearer test-api-key");
  },
};

describe("built-in declarative provider presets", () => {
  test("exposes all unique declarative presets with usable names and URLs", () => {
    const presets = listProviderPresets();
    expect(presets).toHaveLength(EXPECTED_KEYS.length);
    expect(PROVIDER_PRESETS).toHaveLength(EXPECTED_KEYS.length);

    const keys = presets.map((preset) => preset.key);
    expect(new Set(keys).size).toBe(EXPECTED_KEYS.length);
    expect(keys).toEqual(EXPECTED_KEYS);

    for (const preset of presets) {
      expect(providerNameSchema.safeParse(preset.key).success, preset.key).toBe(true);
      expect(preset.display_name.length, preset.key).toBeGreaterThan(0);
      expect(preset.digest).toMatch(/^[a-f0-9]{64}$/);
      const parsedUrl = new URL(preset.default_base_url);
      expect(parsedUrl.protocol === "https:" || parsedUrl.protocol === "http:", preset.key).toBe(
        true,
      );
      expect(hasProviderPreset(preset.key)).toBe(true);
    }

    expect(getProviderPreset("openai-compatible")?.key).toBe("openai_compatible");
    expect(hasProviderPreset("openai-compatible")).toBe(true);
    expect(getProviderPreset("unknown-provider")).toBeNull();
  });

  test("preserves authentic auth, framing, endpoint, reasoning, and cache details on ported presets", () => {
    expect(getProviderPreset("bedrock")?.config.stream_framing).toBe("bedrock_eventstream");
    expect(getProviderPreset("bedrock")?.config.auth).toEqual({
      scheme: "aws_sigv4",
      service: "bedrock",
    });
    expect(getProviderPreset("vertex")?.config.auth).toEqual({ scheme: "gcp_vertex_oauth" });
    expect(getProviderPreset("azure")?.config.auth).toEqual({
      scheme: "azure_key",
      default_api_version: "2024-10-21",
    });
    expect(getProviderPreset("anthropic")?.config.extra_headers).toEqual({
      "anthropic-version": "2023-06-01",
    });
    expect(getProviderPreset("deepseek")?.config.usage_cache_partition).toEqual({
      hit_field: "prompt_cache_hit_tokens",
      miss_field: "prompt_cache_miss_tokens",
    });
    expect(getProviderPreset("qwen")?.config.endpoints.chat?.path).toBe(
      "/compatible-mode/v1/chat/completions",
    );
    expect(getProviderPreset("minimax")?.config.endpoints.chat?.path).toBe(
      "/v1/text/chatcompletion_v2",
    );
    expect(getProviderPreset("groq")?.config.endpoints.chat?.path).toBe(
      "/openai/v1/chat/completions",
    );
    expect(getProviderPreset("fireworks")?.config.endpoints.chat?.path).toBe(
      "/inference/v1/chat/completions",
    );
    expect(getProviderPreset("cohere")?.config.endpoints.rerank?.path).toBe("/v2/rerank");
    expect(getProviderPreset("perplexity")?.config.endpoints.chat?.path).toBe("/chat/completions");
    expect(getProviderPreset("openai")?.config.endpoints.batches?.path).toBe("/v1/batches");
    expect(getProviderPreset("openai")?.config.endpoints.files?.path).toBe("/v1/files");
    expect(getProviderPreset("openai_compatible")?.config.endpoints.batches?.path).toBe(
      "/v1/batches",
    );
    expect(getProviderPreset("openai_compatible")?.config.endpoints.files?.path).toBe("/v1/files");
  });

  async function plan(
    preset: string,
    channelUrl: string | undefined,
    operation: Operation,
    clientBody: Record<string, unknown>,
    isStream = false,
    upstreamModel = "dep@1",
  ) {
    const resolved = resolveChannelProvider(preset, { base_url: channelUrl });
    expect(resolved, preset).not.toBeNull();
    const { provider, baseUrl } = resolved!;
    const prepared = await prepareUpstreamRequest({
      binding: compileProviderBinding(provider, {
        baseUrl,
        upstreamModel,
        channelAdapterConfig: undefined,
        routeAdapterOverrides: undefined,
        requestPolicy: { conversion_mode: "compat" },
      }),
      signer: testSigner,
      operation,
      clientBody: { model: "public", ...clientBody },
      isStream,
      signal: new AbortController().signal,
    });
    const body =
      typeof prepared.body === "string" ? prepared.body : new TextDecoder().decode(prepared.body);
    return {
      url: prepared.url,
      headers: new Headers(prepared.headers),
      body: JSON.parse(body) as Record<string, unknown>,
    };
  }

  test.each([
    ["nvidia", "https://integrate.api.nvidia.com", "minimaxai/minimax-m3.1-flash"],
    ["huggingface", "https://router.huggingface.co", "reflection/Beam-1.0-501B-A23B:baseten"],
    ["openai_compatible", "https://api.openai.com", "custom/model"],
  ] as const)(
    "property: %s keeps the selected model and bearer auth across streaming modes and channel URL overrides",
    async (preset, origin, model) => {
      const messages = [{ role: "user", content: "hello" }];
      for (const [base, target] of [
        [undefined, origin],
        ["https://custom.example/tenant/v1/", "https://custom.example/tenant"],
      ] as const) {
        for (const stream of [false, true]) {
          const { url, headers, body } = await plan(
            preset,
            base,
            "chat",
            { messages, stream },
            stream,
            model,
          );
          expect(url.href).toBe(target + "/v1/chat/completions");
          expect(headers.get("authorization")).toBe("Bearer test-api-key");
          expect(headers.get("accept")).toBe(stream ? "text/event-stream" : null);
          expect(body).toMatchObject({ model, messages, stream });
          if (stream) expect(body.stream_options).toMatchObject({ include_usage: true });
          else expect(body.stream_options).toBeUndefined();
        }
      }
    },
  );

  test.each(["nvidia", "huggingface"])(
    "property: %s forwards Chat output limits as max_tokens without changing an explicit cap",
    async (preset) => {
      const messages = [{ role: "user", content: "hello" }];
      for (const [limits, cap] of [
        [{ max_completion_tokens: 1 }, 1],
        [{ max_tokens: 19 }, 19],
        [{ max_tokens: 17, max_completion_tokens: 23 }, 17],
      ] as const) {
        const { body } = await plan(preset, undefined, "chat", { messages, ...limits });
        expect(body.max_tokens).toBe(cap);
        expect(body.max_completion_tokens).toBeUndefined();
      }
    },
  );

  test.each(["anthropic", "openai", "openai_compatible", "azure"])(
    "property: multipart uploads for %s keep the file and use the file endpoint regardless of model",
    async (preset) => {
      const baseUrl = "https://upstream.example";
      const { provider } = resolveChannelProvider(preset, { base_url: baseUrl })!;
      for (const upstreamModel of ["model-one", "dep@2"]) {
        for (const content of [
          "a 文档",
          Uint8Array.of(0xff),
          Uint8Array.of(0, 0x80, 0xc3, 0x28, 0xff),
          Uint8Array.from({ length: 256 }, (_, i) => i),
        ]) {
          const prepared = await prepareUpstreamRequest({
            binding: compileProviderBinding(provider, {
              baseUrl,
              upstreamModel,
              channelAdapterConfig: undefined,
              routeAdapterOverrides: undefined,
              requestPolicy: {},
            }),
            signer: testSigner,
            operation: "files",
            clientBody: { model: "public" },
            multipartEntries: [
              ["model", "public"],
              ["file", new File([content], "notes.txt")],
            ],
            isStream: false,
            signal: new AbortController().signal,
          });
          expect(prepared.url.pathname).toBe(preset === "azure" ? "/openai/v1/files" : "/v1/files");
          const form = await new Response(prepared.body as BodyInit, {
            headers: prepared.headers,
          }).formData();
          expect(form.has("model")).toBe(false);
          const file = form.get("file") as File;
          if (typeof content === "string") expect(await file.text()).toBe(content);
          else expect(new Uint8Array(await file.arrayBuffer())).toEqual(content);
        }
      }
    },
  );

  test("symptom: switching a conversation to Claude mid-session fails on unsigned thinking", async () => {
    const request = {
      max_tokens: 8,
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan", signature: "" },
            { type: "text", text: "hi" },
          ],
        },
        { role: "user", content: "go" },
      ],
    };
    for (const [preset, kept] of [
      ["anthropic", ["text"]],
      ["vertex_anthropic", ["text"]],
    ] as const) {
      const { body } = await plan(preset, "https://upstream.example", "messages", request);
      const [assistant] = body.messages as { content: { type: string }[] }[];
      expect(
        assistant!.content.map(({ type }) => type),
        preset,
      ).toEqual([...kept]);
    }
  });

  test("symptom: Azure Responses, image and speech requests are sent to the chat completions path", async () => {
    const base = "https://r.openai.azure.com";
    const input = [{ role: "user", content: "hi" }];
    for (const [operation, path, request] of [
      ["responses", "/openai/v1/responses", { input }],
      ["images", "/openai/v1/images/generations", { prompt: "cat" }],
      ["speech", "/openai/v1/audio/speech", { input: "hi", voice: "alloy" }],
    ] as const) {
      const { url, body } = await plan("azure", base, operation, request);
      expect(url.pathname, operation).toBe(path);
      expect(url.searchParams.get("api-version"), operation).toBe("preview");
      expect(body.model, operation).toBe("dep@1");
    }
    const chat = await plan("azure", base, "chat", { messages: input });
    expect(chat.url.pathname).toBe("/openai/deployments/dep%401/chat/completions");
  });

  test("Claude on Vertex uses raw predict paths and the Vertex body envelope", async () => {
    const root = "/v1/projects/p/locations/global/publishers/anthropic";
    const request = { max_tokens: 8, messages: [{ role: "user", content: "hi" }] };
    for (const [stream, method] of [
      [false, "rawPredict"],
      [true, "streamRawPredict"],
    ] as const) {
      const { url, body } = await plan(
        "vertex_anthropic",
        `https://aiplatform.googleapis.com${root}`,
        "messages",
        { ...request, stream },
        stream,
      );
      expect(decodeURIComponent(url.pathname)).toBe(`${root}/models/dep@1:${method}`);
      expect(body).toEqual({ ...request, stream, anthropic_version: "vertex-2023-10-16" });
    }
  });

  test("resolveChannelProvider round-trips every model preset through @gateway/ai prepareUpstreamRequest", async () => {
    const controller = new AbortController();
    for (const preset of PROVIDER_PRESETS.filter(({ key }) => key !== "http_api")) {
      const resolved = resolveChannelProvider(preset.key, {
        extra_headers: { "x-channel-tag": "canary" },
      });
      expect(resolved, preset.key).not.toBeNull();
      const binding = compileProviderBinding(resolved!.provider, {
        baseUrl: resolved!.baseUrl,
        upstreamModel: "test-model-v1",
        channelAdapterConfig: undefined,
        routeAdapterOverrides: undefined,
        requestPolicy: undefined,
      });
      const prepared = await prepareUpstreamRequest({
        binding,
        signer: testSigner,
        operation: "chat",
        clientBody: {
          model: "test-model-v1",
          messages: [{ role: "user", content: "hello" }],
          max_tokens: 64,
        },
        isStream: false,
        signal: controller.signal,
      });
      expect(prepared.url.origin, preset.key).toBe(new URL(preset.default_base_url).origin);
      const headerValue =
        prepared.headers instanceof Headers
          ? prepared.headers.get("x-channel-tag")
          : prepared.headers["x-channel-tag"];
      expect(headerValue, preset.key).toBe("canary");
      const rawBody =
        typeof prepared.body === "string" ? prepared.body : new TextDecoder().decode(prepared.body);
      expect(() => JSON.parse(rawBody), preset.key).not.toThrow();
    }

    expect(resolveChannelProvider("nonexistent_vendor")).toBeNull();
    expect(resolveChannelProvider("openai-compatible")?.provider.name).toBe("openai_compatible");
  });
});

async function convertedBody(preset: string, upstreamModel: string, extra: object) {
  const { provider: resolved, baseUrl } = resolveChannelProvider(preset)!;
  const prepared = await prepareUpstreamRequest({
    binding: compileProviderBinding(resolved, {
      baseUrl,
      upstreamModel,
      channelAdapterConfig: undefined,
      routeAdapterOverrides: undefined,
      requestPolicy: { conversion_mode: "compat" },
    }),
    signer: testSigner,
    operation: "chat",
    clientBody: { model: "public", messages: [{ role: "user", content: "hi" }], ...extra },
    isStream: false,
    signal: new AbortController().signal,
  });
  return { body: JSON.parse(String(prepared.body)), dropped: prepared.droppedFields };
}

test("symptom: Chat sampling defaults make every converted request to newer Claude models fail", async () => {
  const sampling = { temperature: 0.7, top_p: 0.9 };
  for (const model of [
    "claude-opus-5-5",
    "claude-opus-5-6",
    "claude-sonnet-5",
    "claude-opus-4-7",
  ]) {
    const { body, dropped } = await convertedBody("anthropic", model, sampling);
    expect(body.temperature, model).toBeUndefined();
    expect(body.top_p, model).toBeUndefined();
    expect(dropped.sort(), model).toEqual(["temperature", "top_p"]);
  }
  const older = await convertedBody("anthropic", "claude-sonnet-4-6", { temperature: 0.7 });
  expect(older.body.temperature).toBe(0.7);
  expect(older.dropped).toEqual([]);
});

test("symptom: reasoning effort reaches Claude models in a form they reject", async () => {
  const effort = { reasoning_effort: "xhigh" };
  const haiku = await convertedBody("anthropic", "claude-haiku-4-5-20251001", effort);
  expect(haiku.body.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
  expect(haiku.body.output_config).toBeUndefined();
  const opus = await convertedBody("anthropic", "claude-opus-5-6", effort);
  expect(opus.body).toMatchObject({
    thinking: { type: "adaptive" },
    output_config: { effort: "xhigh" },
  });
});

test("symptom: Chat audio input never reaches Gemini although it accepts audio", async () => {
  const messages = [
    {
      role: "user",
      content: [{ type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } }],
    },
  ];
  const { body } = await convertedBody("gemini", "gemini-3.8-flash", { messages });
  expect(body.contents[0].parts).toEqual([
    { inlineData: { mimeType: "audio/wav", data: "UklGRg==" } },
  ]);
});
