import { describe, expect, test } from "bun:test";
import {
  randomAnswer,
  streamAnswer,
  unaryAnswer,
  type Answer,
  type Json,
} from "../../../../../tests/support/protocol-answers.ts";
import { createRandom, type Random } from "../../../../../tests/support/random.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import { decodeRequest, encodeRequest } from "../convert/request.ts";
import { decodeResponse, encodeResponse } from "../convert/response.ts";
import { StreamTranslator } from "../convert/stream.ts";
import { hasGeneratedResponseOutput } from "../review/response.ts";
import { encodeSSE, SSEParser } from "../wire/sse.ts";

type Mode = "strict" | "compat";

const targets = ["responses", "messages", "gemini"] as const;
const dialects = { responses: "openai", messages: "anthropic", gemini: "gemini" } as const;
const loss = expect.objectContaining({ status: 422, code: "conversion_loss" });
const user = { role: "user", content: "hi" };
const patch = { type: "custom", custom: { name: "patch", description: "Edit a file" } };
const lookup = { name: "lookup", parameters: { type: "object", properties: {} } };

function convert(source: Protocol, target: Protocol, body: Json, mode: Mode = "compat") {
  const droppedFields: string[] = [];
  const request = decodeRequest(body, source, { mode });
  const payload: Json = encodeRequest(request, target, "m", { mode, droppedFields });
  return { payload, droppedFields };
}

function bindingsOf(source: Protocol, body: Json) {
  return decodeRequest(body, source, { mode: "compat" }).toolBindings;
}

function sentCall(target: (typeof targets)[number], payload: Json) {
  if (target === "responses") {
    const call = payload.input.find((item: Json) => item.type === "function_call");
    const result = payload.input.find((item: Json) => item.type === "function_call_output");
    return {
      name: call.name,
      args: JSON.parse(call.arguments),
      linked: call.call_id === result.call_id,
      result: JSON.stringify(result.output),
    };
  }
  if (target === "messages") {
    const blocks = payload.messages.flatMap((message: Json) =>
      Array.isArray(message.content) ? message.content : [],
    );
    const call = blocks.find((block: Json) => block.type === "tool_use");
    const result = blocks.find((block: Json) => block.type === "tool_result");
    return {
      name: call.name,
      args: call.input,
      linked: call.id === result.tool_use_id,
      result: JSON.stringify(result.content),
    };
  }
  const parts = payload.contents.flatMap((content: Json) => content.parts);
  const call = parts.find((part: Json) => part.functionCall).functionCall;
  const result = parts.find((part: Json) => part.functionResponse).functionResponse;
  return {
    name: call.name,
    args: call.args,
    linked: call.id === result.id && call.name === result.name,
    result: JSON.stringify(result.response),
  };
}

function sentTool(target: (typeof targets)[number], payload: Json) {
  if (target === "gemini") return payload.tools[0].functionDeclarations[0];
  return payload.tools[0];
}

function sentChoice(target: (typeof targets)[number], payload: Json) {
  if (target === "gemini") return payload.toolConfig.functionCallingConfig.allowedFunctionNames[0];
  return payload.tool_choice.name;
}

describe("requests", () => {
  test.each(targets)(
    "symptom: a Chat request with custom tools and their history is refused for %s",
    (target) => {
      const { payload, droppedFields } = convert("chat", target, {
        messages: [
          user,
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "c1", type: "custom", custom: { name: "patch", input: 'a "quoted"\nline' } },
            ],
          },
          { role: "tool", tool_call_id: "c1", content: "applied" },
        ],
        tools: [patch],
        tool_choice: { type: "custom", custom: { name: "patch" } },
      });
      expect(sentTool(target, payload)).toMatchObject({
        name: "patch",
        description: "Edit a file",
      });
      expect(sentChoice(target, payload)).toBe("patch");
      const call = sentCall(target, payload);
      expect(call).toMatchObject({
        name: "patch",
        args: { input: 'a "quoted"\nline' },
        linked: true,
      });
      expect(call.result).toContain("applied");
      expect(droppedFields).toEqual([]);
    },
  );

  test.each(targets)(
    "symptom: a Chat request with functions and function messages is refused for %s",
    (target) => {
      const { payload } = convert("chat", target, {
        messages: [
          user,
          {
            role: "assistant",
            content: null,
            function_call: { name: "lookup", arguments: '{"q":1}' },
          },
          { role: "function", name: "lookup", content: "found" },
        ],
        functions: [lookup],
        function_call: { name: "lookup" },
      });
      expect(sentTool(target, payload).name).toBe("lookup");
      expect(sentChoice(target, payload)).toBe("lookup");
      const call = sentCall(target, payload);
      expect(call).toMatchObject({ name: "lookup", args: { q: 1 }, linked: true });
      expect(call.result).toContain("found");
    },
  );

  test("legacy functions ask the upstream for one call at a time", () => {
    const body = { messages: [user], functions: [lookup] };
    expect(convert("chat", "responses", body).payload.parallel_tool_calls).toBe(false);
    expect(convert("chat", "messages", body).payload.tool_choice).toMatchObject({
      disable_parallel_tool_use: true,
    });
    expect(convert("chat", "gemini", body).droppedFields).toEqual(["parallel_tool_calls"]);
  });

  test("a function result answers the latest call of that function", () => {
    const call = (q: number) => ({
      role: "assistant",
      content: null,
      function_call: { name: "lookup", arguments: JSON.stringify({ q }) },
    });
    const { payload } = convert("chat", "responses", {
      messages: [user, call(1), user, call(2), { role: "function", name: "lookup", content: "b" }],
      functions: [lookup],
    });
    const second = payload.input.filter((item: Json) => item.type === "function_call")[1];
    const result = payload.input.findLast((item: Json) => item.type === "function_call_output");
    expect(second.arguments).toBe('{"q":2}');
    expect(result).toMatchObject({ call_id: second.call_id });
    expect(JSON.stringify(result.output)).toContain("b");
  });

  test("allowed_tools keeps only the custom tools it names", () => {
    const { payload } = convert("chat", "messages", {
      messages: [user],
      tools: [patch, { type: "function", function: lookup }],
      tool_choice: {
        type: "allowed_tools",
        allowed_tools: {
          mode: "required",
          tools: [{ type: "custom", custom: { name: "patch" } }],
        },
      },
    });
    expect(payload.tools.map((tool: Json) => tool.name)).toEqual(["patch"]);
    expect(payload.tool_choice.type).toBe("any");
  });

  test.each([
    [
      "chat",
      {
        messages: [user],
        tools: [
          {
            type: "custom",
            custom: {
              name: "patch",
              format: { type: "grammar", grammar: { syntax: "lark", definition: "start: WORD" } },
            },
          },
        ],
      },
    ],
    [
      "responses",
      {
        input: "hi",
        tools: [
          {
            type: "custom",
            name: "patch",
            format: { type: "grammar", syntax: "lark", definition: "start: WORD" },
          },
        ],
      },
    ],
  ] as const)(
    "a %s tool grammar becomes an instruction in compat and is refused in strict",
    (source, body) => {
      const { payload, droppedFields } = convert(source, "messages", body);
      expect(payload.tools[0].description).toContain("start: WORD");
      expect(droppedFields).toEqual(["tool.format"]);
      expect(() => convert(source, "messages", body, "strict")).toThrow(loss);
    },
  );

  test("symptom: a Responses tool_choice that names a custom tool is refused", () => {
    const body = { input: "hi", tools: [{ type: "custom", name: "patch" }] };
    const choose = (name: string) => ({ ...body, tool_choice: { type: "custom", name } });
    expect(convert("responses", "messages", choose("patch")).payload.tool_choice).toMatchObject({
      type: "tool",
      name: "patch",
    });
    expect(() => convert("responses", "messages", choose("other"))).toThrow(loss);
  });

  test.each([
    ["functions next to tools", { functions: [lookup], tools: [patch] }],
    [
      "a function_call that names no function",
      { functions: [lookup], function_call: { name: "x" } },
    ],
    ["a custom tool without a body", { tools: [{ type: "custom" }] }],
    [
      "an unknown custom format",
      { tools: [{ type: "custom", custom: { name: "patch", format: { type: "binary" } } }] },
    ],
  ])("refuses %s", (_name, extra) => {
    expect(() => convert("chat", "messages", { messages: [user], ...extra })).toThrow(loss);
  });

  test("integers beyond double precision in a legacy schema and custom input stay exact", () => {
    const { payload } = convert("chat", "responses", {
      messages: [
        user,
        {
          role: "assistant",
          tool_calls: [
            { id: "c", type: "custom", custom: { name: "patch", input: "9007199254740993" } },
          ],
        },
        { role: "tool", tool_call_id: "c", content: "ok" },
      ],
      tools: [patch],
    });
    expect(sentCall("responses", payload).args).toEqual({ input: "9007199254740993" });
  });
});

type ChatReading = { text: string; calls: Json[]; legacy: Json; finish: string | null };

function readUnary(body: Json): ChatReading {
  const [{ message, finish_reason: finish }] = body.choices;
  return {
    text: message.content ?? "",
    calls: message.tool_calls ?? [],
    legacy: message.function_call ?? null,
    finish,
  };
}

function readStream(chunks: readonly Uint8Array[]): ChatReading {
  const reading: ChatReading = { text: "", calls: [], legacy: null, finish: null };
  for (const { data } of new SSEParser().feed(Buffer.concat(chunks), true)) {
    if (data === "[DONE]") continue;
    const [choice] = JSON.parse(data).choices;
    if (!choice) continue;
    const { content, tool_calls: calls = [], function_call: legacy } = choice.delta;
    reading.text += content ?? "";
    for (const { index, ...call } of calls) {
      const known = reading.calls[index];
      if (known) known.function.arguments += call.function.arguments;
      else reading.calls[index] = call;
    }
    if (legacy && reading.legacy) reading.legacy.arguments += legacy.arguments;
    else if (legacy) reading.legacy = legacy;
    reading.finish = choice.finish_reason ?? reading.finish;
  }
  return reading;
}

function answerBoth(random: Random, source: (typeof targets)[number], answer: Answer, body: Json) {
  const toolBindings = bindingsOf("chat", body);
  const decoded = decodeResponse(unaryAnswer(source, answer), source, dialects[source]);
  const whole = readUnary(encodeResponse(decoded, "chat", "m", undefined, toolBindings));
  const translator = new StreamTranslator(source, "chat", dialects[source], "m", { toolBindings });
  const chunks: Uint8Array[] = [];
  for (const event of new SSEParser().feed(streamAnswer(random, source, answer), true))
    chunks.push(...translator.consume(event).chunks);
  chunks.push(...translator.finalize());
  return { whole, streamed: readStream(chunks) };
}

const names = ["fn_0", "fn_1", "fn_2", "fn_3", "fn_4"];

describe("answers", () => {
  test.each(targets)(
    "property: a %s answer returns custom calls with their exact input, streamed or whole",
    (source) => {
      let custom = 0;
      for (let seed = 1; seed <= 200; seed++) {
        const random = createRandom(seed);
        const answer = randomAnswer(random, source);
        const isCustom = names.map(() => random.chance(0.5));
        isCustom[0] = true;
        const expected: Json[] = [];
        for (const segment of answer.segments) {
          if (segment.kind !== "tool") continue;
          const { id, name } = segment;
          if (isCustom[names.indexOf(name)]) {
            const input = random.pick(["", "plain", '{"a":1}', 'q"\\\n', "中文🌍"]);
            segment.args = { input };
            expected.push({ id, type: "custom", custom: { name, input } });
            custom++;
          } else {
            const args = JSON.stringify(segment.args);
            expected.push({ id, type: "function", function: { name, arguments: args } });
          }
        }
        const { whole, streamed } = answerBoth(random, source, answer, {
          messages: [user],
          tools: names.map((name, index) =>
            isCustom[index]
              ? { type: "custom", custom: { name } }
              : { type: "function", function: { name } },
          ),
        });
        expect(whole.calls, `seed ${seed}`).toEqual(expected);
        expect(streamed, `seed ${seed}`).toEqual(whole);
      }
      expect(custom).toBeGreaterThan(50);
    },
  );

  test.each(targets)(
    "property: a client that sent functions gets one function_call from %s, streamed or whole",
    (source) => {
      let called = 0;
      for (let seed = 1; seed <= 200; seed++) {
        const random = createRandom(seed);
        const answer = randomAnswer(random, source);
        const first = answer.segments.find((segment) => segment.kind === "tool");
        const { whole, streamed } = answerBoth(random, source, answer, {
          messages: [user],
          functions: names.map((name) => ({ name })),
        });
        expect(whole.calls, `seed ${seed}`).toEqual([]);
        expect(whole.legacy, `seed ${seed}`).toEqual(
          first?.kind === "tool"
            ? { name: first.name, arguments: JSON.stringify(first.args) }
            : null,
        );
        if (first) {
          called++;
          expect(whole.finish, `seed ${seed}`).toBe("function_call");
        }
        expect(streamed, `seed ${seed}`).toEqual(whole);
      }
      expect(called).toBeGreaterThan(50);
    },
  );

  const brokenCall = (finish: "stop" | "length") => ({
    id: "r",
    type: "message",
    role: "assistant",
    content: [
      { type: "text", text: "Working" },
      { type: "tool_use", id: "c", name: "patch", input: {} },
    ],
    stop_reason: finish === "length" ? "max_tokens" : "tool_use",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const restore = (finish: "stop" | "length") =>
    readUnary(
      encodeResponse(
        decodeResponse(brokenCall(finish), "messages", "anthropic"),
        "chat",
        "m",
        undefined,
        bindingsOf("chat", { messages: [user], tools: [patch] }),
      ),
    );

  test("a custom call cut off by the output limit is left out and the text is kept", () => {
    expect(restore("length")).toEqual({
      text: "Working",
      calls: [],
      legacy: null,
      finish: "length",
    });
  });

  test("symptom: a finished custom call without an input discarded the text before it", () => {
    expect(restore("stop")).toMatchObject({ text: "Working", finish: "tool_calls" });
  });
});

describe("native Chat", () => {
  const call = { id: "c", type: "custom", custom: { name: "patch", input: "body" } };

  test("symptom: an answer that only calls a custom tool counts as empty", () => {
    const body = (tool: Json) => ({
      choices: [{ message: { role: "assistant", content: null, tool_calls: [tool] } }],
    });
    expect(hasGeneratedResponseOutput(body(call), "chat")).toBe(true);
    expect(
      hasGeneratedResponseOutput(body({ ...call, custom: { name: "", input: "" } }), "chat"),
    ).toBe(false);
  });

  test("symptom: a streamed custom tool call is missing from the output estimate", () => {
    const translator = new StreamTranslator("chat", "chat", "openai", "m");
    const frame = {
      id: "r",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] } }],
    };
    for (const event of new SSEParser().feed(encodeSSE(frame), true)) translator.consume(event);
    expect(translator.observedOutput.asciiChars).toBe("patchbody".length);
  });
});

test("property: Chat bridging keeps a custom tool separate from a function sharing its prefix even without an ID", () => {
  const name = "patch_file";
  const input = 'ab"雪';
  const tools = [
    { type: "function", function: { name: "patch" } },
    { type: "custom", custom: { name } },
  ];
  const toolBindings = bindingsOf("chat", { messages: [user], tools });
  for (const id of ["known", undefined]) {
    for (let cut = 1; cut < name.length; cut++) {
      const stream = new StreamTranslator("chat", "chat", "openai", "m", { toolBindings });
      const send = (piece: string, args: string) => {
        const delta = {
          tool_calls: [
            { id, index: 0, type: "function", function: { name: piece, arguments: args } },
          ],
        };
        return stream.consume({
          event: "",
          wire: "",
          id: "",
          data: JSON.stringify({ choices: [{ index: 0, delta }] }),
        }).chunks;
      };
      const chunks = [
        ...send(name.slice(0, cut), ""),
        ...send(name.slice(cut), JSON.stringify({ input })),
      ];
      chunks.push(
        ...stream.consume({ event: "", wire: "", id: "", data: "[DONE]" }).chunks,
        ...stream.finalize(),
      );
      const { calls } = readStream(chunks);
      expect(calls, `cut=${cut} id=${id}`).toEqual([
        { id: id ?? expect.stringMatching(/\S/), type: "custom", custom: { name, input } },
      ]);
    }
  }
});

test("property: a bridged Chat function emits a single nonempty ID and releases arguments as soon as it arrives", () => {
  const tools = [patch, { type: "function", function: lookup }];
  const toolBindings = bindingsOf("chat", { messages: [user], tools });
  const args = '{"n":123}';
  for (let cut = 1; cut < args.length; cut++) {
    for (const arrival of ["start", "middle", "never"]) {
      const stream = new StreamTranslator("chat", "chat", "openai", "m", { toolBindings });
      const send = (name: string, value: string, id?: string) => {
        const delta = {
          tool_calls: [{ id, index: 0, type: "function", function: { name, arguments: value } }],
        };
        const data = JSON.stringify({ choices: [{ index: 0, delta }] });
        return stream.consume({ event: "", wire: "", id: "", data }).chunks;
      };
      const label = `cut=${cut} arrival=${arrival}`;
      const chunks = send("lookup", args.slice(0, cut), arrival === "start" ? "id" : undefined);
      if (arrival === "start")
        expect(readStream(chunks).calls, label).toMatchObject([
          { id: "id", function: { arguments: args.slice(0, cut) } },
        ]);
      if (arrival === "middle") {
        chunks.push(...send("", "", "id"));
        expect(readStream(chunks).calls, label).toMatchObject([
          { id: "id", function: { arguments: args.slice(0, cut) } },
        ]);
      }
      chunks.push(
        ...send("", args.slice(cut)),
        ...stream.consume({ event: "", wire: "", id: "", data: "[DONE]" }).chunks,
        ...stream.finalize(),
      );
      expect(readStream(chunks).calls, label).toEqual([
        {
          id: arrival === "never" ? expect.stringMatching(/\S/) : "id",
          type: "function",
          function: { name: "lookup", arguments: args },
        },
      ]);
    }
  }
});

test("property: a bridged Chat function with an unambiguous name can start before its first argument", () => {
  for (const name of ["lookup", "patches"]) {
    const tools = [patch, { type: "function", function: { name } }];
    const stream = new StreamTranslator("chat", "chat", "openai", "m", {
      toolBindings: bindingsOf("chat", { messages: [user], tools }),
    });
    const delta = { tool_calls: [{ id: "id", index: 0, type: "function", function: { name } }] };
    const data = JSON.stringify({ choices: [{ index: 0, delta }] });
    const { chunks } = stream.consume({ event: "", wire: "", id: "", data });
    expect(readStream(chunks).calls, name).toMatchObject([{ id: "id", function: { name } }]);
  }
});
