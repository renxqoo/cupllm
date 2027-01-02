import { expect, test } from "bun:test";
import type { Protocol } from "../../values/vocabulary.ts";
import { decodeRequest, encodeRequest } from "../convert/request.ts";
import type { ConversionMode } from "../ir/request.ts";

type Json = Record<string, unknown>;

function convert(source: Protocol, target: Protocol, body: Json, mode: ConversionMode = "compat") {
  const droppedFields: string[] = [];
  const request = decodeRequest(body, source, { mode });
  const payload = encodeRequest(request, target, "m", { mode, droppedFields });
  return { payload: payload as Json, droppedFields };
}

const loss = expect.objectContaining({ status: 422, code: "conversion_loss" });
const parameters = { type: "object", properties: { city: { type: "string" } } };
const targets = ["responses", "messages", "gemini"] as const;

const sdkToolTurn = {
  messages: [
    { role: "user", content: "Weather in Paris?" },
    {
      content: null,
      refusal: null,
      role: "assistant",
      annotations: [],
      audio: null,
      function_call: null,
      tool_calls: [
        {
          id: "call_1",
          function: { arguments: '{"city":"Paris"}', name: "get_weather" },
          type: "function",
          index: 0,
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "18C" },
  ],
  tools: [{ type: "function", function: { name: "get_weather", parameters } }],
};

test.each(targets)(
  "property: all SDK assistant null subsets preserve tool arguments and results in %s",
  (target) => {
    const fields = ["content", "refusal", "audio", "function_call"];
    const [question, assistant, result] = sdkToolTurn.messages;
    const history = (mask: number) => ({
      ...sdkToolTurn,
      messages: [
        question,
        Object.fromEntries(
          Object.entries(assistant!).filter(
            ([field]) => !fields.includes(field) || mask & (1 << fields.indexOf(field)),
          ),
        ),
        result,
      ],
    });
    const plain = convert("chat", target, history(0));
    const id = "call_1";
    const name = "get_weather";
    const args = { city: "Paris" };
    if (target === "responses") {
      expect(plain.payload.input).toMatchObject([
        { role: "user" },
        { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) },
        { type: "function_call_output", call_id: id, output: "18C" },
      ]);
    } else if (target === "messages") {
      expect(plain.payload.messages).toMatchObject([
        { role: "user" },
        { role: "assistant", content: [{ type: "tool_use", id, name, input: args }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "18C" }] },
      ]);
    } else {
      expect(plain.payload.contents).toMatchObject([
        { role: "user" },
        { role: "model", parts: [{ functionCall: { id, name, args } }] },
        { role: "user", parts: [{ functionResponse: { id, name, response: { result: "18C" } } }] },
      ]);
    }
    for (let mask = 0; mask < 2 ** fields.length; mask++) {
      const { payload, droppedFields } = convert("chat", target, history(mask));
      expect(payload, `${target} mask=${mask}`).toEqual(plain.payload);
      expect(JSON.stringify(payload)).toContain("Paris");
      expect(JSON.stringify(payload)).toContain("18C");
      expect(droppedFields).toEqual([]);
    }
  },
);

test("null fields carry no meaning in strict mode, while real values still fail", () => {
  const turn = (extra: Json) => ({
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello", ...extra },
      { role: "user", content: "again" },
    ],
  });
  expect(convert("chat", "messages", turn({ function_call: null }), "strict").payload).toEqual(
    convert("chat", "messages", turn({}), "strict").payload,
  );
  for (const mode of ["strict", "compat"] as const)
    expect(() =>
      convert(
        "chat",
        "messages",
        turn({ function_call: { name: "f", arguments: "{}", extra: 1 } }),
        mode,
      ),
    ).toThrow(loss);
});

test.each([
  [
    "chat",
    { messages: [{ role: "user", content: "hi" }] },
    ["metadata", "functions", "function_call", "web_search_options", "stream_options"],
  ],
  [
    "responses",
    { input: "hi" },
    ["metadata", "truncation", "prompt", "conversation", "previous_response_id", "max_tool_calls"],
  ],
  [
    "messages",
    { max_tokens: 5, messages: [{ role: "user", content: "hi" }] },
    ["container", "mcp_servers", "context_management", "metadata"],
  ],
  [
    "gemini",
    { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    ["safetySettings", "cachedContent"],
  ],
] as const)(
  "property: each subset of unset optional fields is equivalent to omission in strict %s requests",
  (source, body, fields) => {
    for (const target of ["chat", "responses", "messages", "gemini"] as const) {
      if (target === source) continue;
      const plain = convert(source, target, body, "strict").payload;
      for (let mask = 1; mask < 2 ** fields.length; mask++) {
        const unset = fields.filter((_, i) => mask & (1 << i));
        const extra = Object.fromEntries(unset.map((field) => [field, null]));
        expect(
          convert(source, target, { ...body, ...extra }, "strict").payload,
          `${source} -> ${target}, null fields: ${unset.join(",")}`,
        ).toEqual(plain);
      }
      expect(() => convert(source, target, { ...body, [fields[0]]: { a: "b" } }, "strict")).toThrow(
        loss,
      );
    }
  },
);

test("symptom: an OpenAI cache breakpoint fails instead of becoming a Claude cache marker", () => {
  const body = (mode: string) => ({
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "doc", prompt_cache_breakpoint: { mode } }],
      },
    ],
  });
  const explicit = convert("chat", "messages", body("explicit"));
  expect(explicit.payload.messages).toEqual([
    {
      role: "user",
      content: [{ type: "text", text: "doc", cache_control: { type: "ephemeral" } }],
    },
  ]);
  const implicit = convert("chat", "messages", body("implicit"));
  expect(JSON.stringify(implicit.payload)).not.toContain("cache_control");
  expect(JSON.stringify(convert("chat", "gemini", body("explicit")).payload)).toContain("doc");
});

for (const source of ["chat", "messages"] as const) {
  const tool =
    source === "chat"
      ? { type: "function", function: { name: "get_weather", parameters } }
      : { name: "get_weather", input_schema: parameters };
  const request = (hints: Json) => ({
    max_tokens: 64,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ ...tool, ...hints }],
  });
  for (const target of ["chat", "messages", "responses", "gemini"] as const) {
    if (target === source) continue;
    test(`property: optional loading hints keep the ${source} tool usable via ${target} only with direct access`, () => {
      const plain = convert(source, target, request({}));
      expect(JSON.stringify(plain.payload)).toContain("get_weather");
      expect(plain.droppedFields).toEqual([]);
      expect(convert(source, target, request({}), "strict").payload).toEqual(plain.payload);
      const code = "code_execution_20260120";
      for (const defer of [undefined, false, true]) {
        for (const examples of [undefined, [{ city: "Oslo" }]]) {
          const hints = {
            ...(defer !== undefined && { defer_loading: defer }),
            ...(examples && { input_examples: examples }),
          };
          for (const callers of [undefined, ["direct"], [code, "direct"], ["direct", code]]) {
            const fields = { ...hints, ...(callers && { allowed_callers: callers }) };
            const label = JSON.stringify(fields);
            const result = convert(source, target, request(fields));
            expect(result.payload, label).toEqual(plain.payload);
            expect(result.droppedFields.sort(), label).toEqual(
              Object.keys(fields)
                .map((key) => `tools.${key}`)
                .sort(),
            );
            if (Object.keys(fields).length)
              expect(() => convert(source, target, request(fields), "strict"), label).toThrow(loss);
          }
          for (const callers of [[], [code], [code, code], code, { code }, false])
            expect(
              () => convert(source, target, request({ ...hints, allowed_callers: callers })),
              JSON.stringify({ hints, callers }),
            ).toThrow(loss);
        }
      }
    });
  }
}
