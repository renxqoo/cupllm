import { expect, test } from "bun:test";
import type { Protocol } from "../../values/vocabulary.ts";
import type { ConversionMode } from "../ir/request.ts";
import { decodeRequest, encodeRequest } from "../convert/request.ts";

type Json = Record<string, unknown>;

const loss = expect.objectContaining({ status: 422, code: "conversion_loss" });

function convert(source: Protocol, target: Protocol, body: Json, mode: ConversionMode = "compat") {
  const droppedFields: string[] = [];
  const request = decodeRequest(body, source, { mode });
  const payload = encodeRequest(request, target, "m", { mode, droppedFields });
  return { payload, droppedFields };
}

const hi = { role: "user", content: "hi" };
const png = "data:image/png;base64,iVBORw0KGgo=";
const weather = { type: "object", properties: { city: { type: "string" } }, required: ["city"] };

function chatImage(detail: string): Json {
  return {
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: png, detail } }] }],
  };
}

test("symptom: a user image with an explicit detail fails every cross-protocol request", () => {
  for (const detail of ["low", "high"]) {
    const { payload, droppedFields } = convert("chat", "responses", chatImage(detail));
    expect(payload.input).toMatchObject([
      { role: "user", content: [{ type: "input_image", image_url: png, detail }] },
    ]);
    expect(droppedFields).toEqual([]);
    const messages = convert("chat", "messages", chatImage(detail));
    expect(messages.payload.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
          },
        ],
      },
    ]);
    expect(messages.droppedFields).toEqual(["image.detail"]);
    const gemini = convert("chat", "gemini", chatImage(detail));
    expect(gemini.payload.contents).toEqual([
      { role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] },
    ]);
    expect(gemini.droppedFields).toEqual(["image.detail"]);
  }
});

test("symptom: Responses detail original fails instead of using the highest detail Chat accepts", () => {
  const body = {
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: png, detail: "original" }],
      },
    ],
  };
  const { payload, droppedFields } = convert("responses", "chat", body);
  expect(payload.messages).toEqual([
    { role: "user", content: [{ type: "image_url", image_url: { url: png, detail: "high" } }] },
  ]);
  expect(droppedFields).toEqual(["image.detail"]);
  expect(() => convert("responses", "chat", body, "strict")).toThrow(loss);
});

test("an unknown image detail stays rejected in compat mode", () => {
  expect(() => convert("chat", "messages", chatImage("ultra"))).toThrow(loss);
});

test("strict mode rejects an image detail that the target cannot express", () => {
  expect(convert("chat", "responses", chatImage("low"), "strict").droppedFields).toEqual([]);
  for (const target of ["messages", "gemini"] as const)
    expect(() => convert("chat", target, chatImage("high"), "strict")).toThrow(loss);
});

test("symptom: Codex cannot leave OpenAI once its history holds encrypted reasoning", () => {
  const body = {
    input: [
      { type: "message", role: "user", content: "a" },
      {
        type: "reasoning",
        id: "rs_1",
        summary: [{ type: "summary_text", text: "plan" }],
        encrypted_content: "opaque",
      },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "b" }] },
      { type: "message", role: "user", content: "c" },
    ],
  };
  const { payload, droppedFields } = convert("responses", "messages", body);
  expect(payload.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "a" }] },
    { role: "assistant", content: [{ type: "text", text: "b" }] },
    { role: "user", content: [{ type: "text", text: "c" }] },
  ]);
  expect(droppedFields).toEqual(["input.encrypted_content", "reasoning_history"]);
  expect(JSON.stringify(payload)).not.toContain("opaque");
  expect(() => convert("responses", "messages", body, "strict")).toThrow(loss);
  const kept = decodeRequest(body, "responses", { mode: "compat" });
  expect(
    encodeRequest(kept, "chat", "m", { mode: "compat", reasoningField: "reasoning_content" })
      .messages,
  ).toContainEqual({
    role: "assistant",
    content: [{ type: "text", text: "b" }],
    reasoning_content: "plan",
  });
});

test("symptom: replayed Chat reasoning containers fail a conversion to another protocol", () => {
  for (const field of ["thinking_blocks", "reasoning_details", "reasoning_items"]) {
    const body = {
      messages: [
        hi,
        { role: "assistant", content: "b", [field]: [{ type: "thinking", signature: "s" }] },
        { role: "user", content: "c" },
      ],
    };
    const { payload, droppedFields } = convert("chat", "gemini", body);
    expect(payload.contents, field).toEqual([
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [{ text: "b" }] },
      { role: "user", parts: [{ text: "c" }] },
    ]);
    expect(droppedFields).toEqual([
      field === "thinking_blocks" ? "reasoning_history" : `message.${field}`,
    ]);
    expect(() => convert("chat", "gemini", body, "strict")).toThrow(loss);
    expect(() =>
      convert("chat", "gemini", { messages: [{ role: "user", content: "b", [field]: [] }] }),
    ).toThrow(loss);
  }
});

test("symptom: a strict function tool fails conversion to Messages and Gemini", () => {
  const body = {
    messages: [hi],
    tools: [{ type: "function", function: { name: "weather", parameters: weather, strict: true } }],
  };
  const messages = convert("chat", "messages", body);
  expect(messages.payload.tools).toEqual([
    { name: "weather", description: "", input_schema: weather },
  ]);
  expect(messages.droppedFields).toEqual(["strict_tool_validation"]);
  const gemini = convert("chat", "gemini", body);
  expect(gemini.payload.tools).toEqual([
    {
      functionDeclarations: [{ name: "weather", description: "", parametersJsonSchema: weather }],
    },
  ]);
  expect(gemini.droppedFields).toEqual(["strict_tool_validation"]);
  expect(convert("chat", "responses", body).payload.tools).toMatchObject([{ strict: true }]);
  for (const target of ["messages", "gemini"] as const)
    expect(() => convert("chat", target, body, "strict")).toThrow(loss);
});

test("symptom: Messages tool hints fail conversion to other protocols", () => {
  const body = {
    max_tokens: 64,
    stream: true,
    messages: [hi],
    tools: [
      {
        name: "weather",
        input_schema: weather,
        strict: true,
        eager_input_streaming: true,
        input_examples: [{ city: "Paris" }],
        defer_loading: true,
      },
    ],
  };
  const chat = convert("messages", "chat", body);
  expect(chat.payload.tools).toEqual([
    { type: "function", function: { name: "weather", description: "", parameters: weather } },
  ]);
  expect(new Set(chat.droppedFields)).toEqual(
    new Set(["strict_tool_validation", "tools.input_examples", "tools.defer_loading"]),
  );
  const gemini = convert("messages", "gemini", body);
  expect(gemini.payload.tools).toEqual([
    {
      functionDeclarations: [{ name: "weather", description: "", parametersJsonSchema: weather }],
    },
  ]);
  expect(gemini.droppedFields).toContain("tools.eager_input_streaming");
  expect(() => convert("messages", "chat", body, "strict")).toThrow(loss);
});

test("symptom: Chat prompt-cache markers fail a cross-protocol request", () => {
  const cache_control = { type: "ephemeral" };
  const body = {
    messages: [
      { role: "system", content: [{ type: "text", text: "s", cache_control }] },
      { role: "user", content: [{ type: "image_url", image_url: { url: png }, cache_control }] },
    ],
    tools: [
      { type: "function", function: { name: "weather", parameters: weather }, cache_control },
    ],
  };
  const { payload, droppedFields } = convert("chat", "gemini", body);
  expect(payload.systemInstruction).toEqual({ parts: [{ text: "s" }] });
  expect(droppedFields).toEqual(["content.cache_control", "tools.cache_control"]);
  expect(JSON.stringify(payload)).not.toContain("ephemeral");
  expect(() => convert("chat", "gemini", body, "strict")).toThrow(loss);
});

test("symptom: Chat participant names, predictions and null options fail a cross-protocol request", () => {
  const body = {
    messages: [{ role: "user", content: "hi", name: "ann" }],
    prediction: { type: "content", content: "x" },
    logprobs: false,
    top_logprobs: null,
    functions: null,
  };
  const { payload, droppedFields } = convert("chat", "messages", body);
  expect(payload.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  expect(new Set(droppedFields)).toEqual(new Set(["message.name", "prediction"]));
  expect(() => convert("chat", "messages", body, "strict")).toThrow(loss);
});

test("requested log probabilities stay rejected because the response would lack them", () => {
  expect(() => convert("chat", "messages", { messages: [hi], logprobs: true })).toThrow(loss);
  expect(() => convert("responses", "messages", { input: "hi", top_logprobs: 3 })).toThrow(loss);
});

const contents = [{ role: "user", parts: [{ text: "hi" }] }];

test("symptom: Gemini options that restate the defaults fail a cross-protocol request", () => {
  for (const generationConfig of [
    { candidateCount: 1 },
    { responseModalities: ["TEXT"] },
    { responseModalities: [] },
    { responseLogprobs: false },
  ]) {
    for (const mode of ["compat", "strict"] as const)
      expect(
        convert("gemini", "chat", { contents, generationConfig }, mode).droppedFields,
        JSON.stringify(generationConfig),
      ).toEqual([]);
  }
  for (const generationConfig of [{ candidateCount: 0 }, { responseModalities: ["AUDIO"] }])
    expect(
      () => convert("gemini", "chat", { contents, generationConfig }),
      JSON.stringify(generationConfig),
    ).toThrow(loss);
});

test("symptom: Gemini tuning hints fail a cross-protocol request", () => {
  for (const [field, value] of [
    ["presencePenalty", 0.5],
    ["frequencyPenalty", 0.5],
    ["mediaResolution", "MEDIA_RESOLUTION_LOW"],
  ] as const) {
    const body = { contents, generationConfig: { [field]: value, temperature: 0.5 } };
    const { payload, droppedFields } = convert("gemini", "chat", body);
    expect(payload.temperature).toBe(0.5);
    expect(droppedFields).toEqual([`generationConfig.${field}`]);
    expect(() => convert("gemini", "chat", body, "strict")).toThrow(loss);
  }
});

test("symptom: Gemini propertyOrdering fails a structured output conversion", () => {
  const body = {
    contents,
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          a: { type: "OBJECT", properties: {}, propertyOrdering: ["z"] },
          propertyOrdering: { type: "STRING" },
        },
        propertyOrdering: ["a"],
      },
    },
  };
  const { payload, droppedFields } = convert("gemini", "chat", body);
  expect(payload.response_format).toMatchObject({
    type: "json_schema",
    json_schema: {
      schema: {
        type: "object",
        properties: {
          a: { type: "object", properties: {} },
          propertyOrdering: { type: "string" },
        },
      },
    },
  });
  expect(JSON.stringify(payload.response_format).match(/propertyOrdering/g)).toHaveLength(1);
  expect(droppedFields).toEqual(["schema.propertyOrdering"]);
  expect(() => convert("gemini", "chat", body, "strict")).toThrow(loss);
});

test("symptom: Gemini JSON mode without a schema fails a cross-protocol request", () => {
  const body = {
    contents,
    systemInstruction: { parts: [{ text: "s" }] },
    generationConfig: { responseMimeType: "application/json" },
  };
  const chat = convert("gemini", "chat", body);
  expect(chat.payload.response_format).toEqual({ type: "json_object" });
  expect(JSON.stringify(chat.payload.messages)).toContain("JSON");
  expect(chat.payload.messages).toContainEqual({
    role: "user",
    content: [{ type: "text", text: "hi" }],
  });
  const responses = convert("gemini", "responses", body);
  expect(responses.payload.text).toEqual({ format: { type: "json_object" } });
  expect(JSON.stringify(responses.payload.input)).toContain("JSON");
  const messages = convert("gemini", "messages", body);
  expect(String(messages.payload.system).match(/JSON/g)).toHaveLength(1);
  for (const { droppedFields } of [chat, responses, messages])
    expect(droppedFields).toContain("generationConfig.responseMimeType");
  expect(() => convert("gemini", "chat", body, "strict")).toThrow(loss);
});

test("symptom: Gemini validated function calling and response schemas fail a cross-protocol request", () => {
  const body = {
    contents,
    tools: [
      {
        functionDeclarations: [
          {
            name: "weather",
            parametersJsonSchema: weather,
            response: { type: "OBJECT" },
          },
        ],
      },
    ],
    toolConfig: { functionCallingConfig: { mode: "VALIDATED" } },
  };
  const { payload, droppedFields } = convert("gemini", "chat", body);
  expect(payload.tool_choice).toBe("auto");
  expect(payload.tools).toEqual([
    { type: "function", function: { name: "weather", description: "", parameters: weather } },
  ]);
  expect(new Set(droppedFields)).toEqual(
    new Set(["tool.functionDeclarations.response", "toolConfig.functionCallingConfig.mode"]),
  );
  expect(() => convert("gemini", "chat", body, "strict")).toThrow(loss);
});

test("symptom: a request for summarized thinking fails on targets without a display option", () => {
  const body = {
    max_tokens: 64,
    messages: [hi],
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "high" },
  };
  const { payload, droppedFields } = convert("messages", "chat", body);
  expect(payload.reasoning_effort).toBe("high");
  expect(droppedFields).toEqual(["thinking.display"]);
  expect(() => convert("messages", "chat", body, "strict")).toThrow(loss);
});
