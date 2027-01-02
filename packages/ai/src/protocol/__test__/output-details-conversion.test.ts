import { describe, expect, test } from "bun:test";
import { validateMeterableContext } from "../../metering.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import { decodeRequest, encodeRequest } from "../convert/request.ts";
import { decodeResponse, encodeResponse } from "../convert/response.ts";
import { StreamTranslator } from "../convert/stream.ts";
import { removeForeignHistory } from "../native/foreign-history.ts";
import { SSEParser } from "../wire/sse.ts";

type Json = Record<string, ReturnType<typeof JSON.parse>>;

const loss = expect.objectContaining({ status: 422, code: "conversion_loss" });
const dialects = {
  chat: "openai",
  responses: "openai",
  messages: "anthropic",
  gemini: "gemini",
} as const;

function convert(source: Protocol, target: Protocol, body: Json) {
  const droppedFields: string[] = [];
  const request = decodeRequest(body, source, { mode: "compat" });
  const payload = encodeRequest(request, target, "m", { mode: "compat", droppedFields }) as Json;
  return { payload, droppedFields };
}

function reply(source: Protocol, target: Protocol, body: Json): Json {
  return encodeResponse(decodeResponse(body, source, dialects[source]), target, "m") as Json;
}

function stream(source: Protocol, target: Protocol, events: Json[]): Json[] {
  const translator = new StreamTranslator(source, target, dialects[source], "m");
  const chunks = events.flatMap(
    (event) =>
      translator.consume({
        event: event.type ?? "message",
        id: "",
        data: JSON.stringify(event),
        wire: "",
      }).chunks,
  );
  if (source === "chat") translator.consume({ event: "message", id: "", data: "[DONE]", wire: "" });
  chunks.push(...translator.finalize());
  return new SSEParser(64 * 1024 * 1024)
    .feed(Buffer.concat(chunks), true)
    .filter((event) => event.data !== "[DONE]")
    .map((event) => JSON.parse(event.data));
}

const messages = [{ role: "user", content: "hi" }];
const contents = [{ role: "user", parts: [{ text: "hi" }] }];

describe("token log probabilities", () => {
  const chatEntry = {
    token: "é",
    logprob: -0.5,
    bytes: [195, 169],
    top_logprobs: [
      { token: "é", logprob: -0.5, bytes: [195, 169] },
      { token: "a", logprob: -1.5, bytes: [97] },
    ],
  };
  const geminiResult = {
    chosenCandidates: [{ token: "é", logProbability: -0.5 }],
    topCandidates: [
      {
        candidates: [
          { token: "é", logProbability: -0.5 },
          { token: "a", logProbability: -1.5 },
        ],
      },
    ],
  };
  const requests: Record<"chat" | "responses" | "gemini", { body: Json; options: Json }> = {
    chat: { body: { messages }, options: { logprobs: true, top_logprobs: 2 } },
    responses: {
      body: { input: "hi" },
      options: { include: ["message.output_text.logprobs"], top_logprobs: 2 },
    },
    gemini: {
      body: { contents },
      options: { generationConfig: { responseLogprobs: true, logprobs: 2 } },
    },
  };
  const bodies: Record<"chat" | "responses" | "gemini", Json> = {
    chat: {
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "é" },
          logprobs: { content: [chatEntry], refusal: null },
          finish_reason: "stop",
        },
      ],
    },
    responses: {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "é", annotations: [], logprobs: [chatEntry] }],
        },
      ],
    },
    gemini: {
      candidates: [
        {
          index: 0,
          content: { role: "model", parts: [{ text: "é" }] },
          logprobsResult: geminiResult,
          finishReason: "STOP",
        },
      ],
    },
  };
  const read = {
    chat: (body: Json) => body.choices[0].logprobs.content,
    responses: (body: Json) => body.output[0].content[0].logprobs,
    gemini: (body: Json) => body.candidates[0].logprobsResult,
  };
  const pairs = (["chat", "responses", "gemini"] as const).flatMap((source) =>
    (["chat", "responses", "gemini"] as const)
      .filter((target) => target !== source)
      .map((target) => [source, target] as const),
  );

  test.each(pairs)("%s requests reach %s and its answer keeps them", (source, target) => {
    const { body, options } = requests[source];
    const { payload, droppedFields } = convert(source, target, { ...body, ...options });
    expect(payload).toMatchObject(requests[target].options);
    expect(droppedFields).toEqual([]);
    const expected = source === "gemini" ? geminiResult : [chatEntry];
    expect(read[source](reply(target, source, bodies[target]))).toEqual(expected);
  });

  test("a stream delivers them beside the text and repeats them in the final Responses item", () => {
    const delta = (content: string, entry: Json): Json => ({
      choices: [{ index: 0, delta: { content }, logprobs: { content: [entry] } }],
    });
    const second = { token: "b", logprob: -0.1, bytes: [98], top_logprobs: [] };
    const events = stream("chat", "responses", [
      delta("é", chatEntry),
      delta("b", second),
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]);
    expect(
      events
        .filter(({ type }) => type === "response.output_text.delta")
        .map(({ logprobs }) => logprobs),
    ).toEqual([[chatEntry], [second]]);
    expect(events.at(-1)!.response.output[0].content[0].logprobs).toEqual([chatEntry, second]);

    const [chunk] = stream("gemini", "chat", [bodies.gemini]).filter(
      ({ choices }) => choices[0].delta.content,
    );
    expect(chunk!.choices[0].logprobs.content).toEqual([chatEntry]);
  });

  test("Claude has no log probabilities, so asking for them fails instead of losing them", () => {
    for (const source of ["chat", "responses", "gemini"] as const) {
      const { body, options } = requests[source];
      expect(() => convert(source, "messages", { ...body, ...options })).toThrow(loss);
    }
  });

  test.each([21, -1, 1.5, "3"])("rejects top_logprobs %p", (top_logprobs) => {
    expect(() => convert("chat", "gemini", { messages, logprobs: true, top_logprobs })).toThrow(
      loss,
    );
  });
});

describe("server-side code execution", () => {
  const tools: Record<"responses" | "messages" | "gemini", { body: Json; tool: Json }> = {
    responses: {
      body: { input: "hi" },
      tool: { type: "code_interpreter", container: { type: "auto" } },
    },
    messages: {
      body: { messages, max_tokens: 9 },
      tool: { type: "code_execution_20250825", name: "code_execution" },
    },
    gemini: { body: { contents }, tool: { codeExecution: {} } },
  };
  const answers: Record<"responses" | "messages" | "gemini", Json> = {
    responses: {
      status: "completed",
      output: [
        {
          id: "ci_up",
          type: "code_interpreter_call",
          status: "completed",
          container_id: "cntr_up",
          code: "print(2+2)",
          outputs: [{ type: "logs", logs: "4\n" }],
        },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Four" }] },
      ],
    },
    messages: {
      content: [
        {
          type: "server_tool_use",
          id: "srvtoolu_1",
          name: "code_execution",
          input: { code: "print(2+2)" },
        },
        {
          type: "code_execution_tool_result",
          tool_use_id: "srvtoolu_1",
          content: {
            type: "code_execution_result",
            stdout: "4\n",
            stderr: "",
            return_code: 0,
            content: [],
          },
        },
        { type: "text", text: "Four" },
      ],
      stop_reason: "end_turn",
    },
    gemini: {
      candidates: [
        {
          index: 0,
          content: {
            role: "model",
            parts: [
              { executableCode: { language: "PYTHON", code: "print(2+2)" } },
              { codeExecutionResult: { outcome: "OUTCOME_OK", output: "4\n" } },
              { text: "Four" },
            ],
          },
          finishReason: "STOP",
        },
      ],
    },
  };
  const expected: Record<"responses" | "messages" | "gemini", (body: Json) => void> = {
    responses: ({ output }) => {
      expect(output).toMatchObject([
        {
          type: "code_interpreter_call",
          status: "completed",
          code: "print(2+2)",
          outputs: [{ type: "logs", logs: "4\n" }],
        },
        { type: "message", content: [{ text: "Four" }] },
      ]);
      expect(output[0].container_id).toBeString();
    },
    messages: ({ content }) => {
      expect(content).toMatchObject([
        { type: "server_tool_use", name: "code_execution", input: { code: "print(2+2)" } },
        {
          type: "code_execution_tool_result",
          tool_use_id: content[0].id,
          content: { stdout: "4\n", stderr: "", return_code: 0 },
        },
        { type: "text", text: "Four" },
      ]);
    },
    gemini: ({ candidates: [{ content }] }) => {
      expect(content.parts).toMatchObject([
        { executableCode: { language: "PYTHON", code: "print(2+2)" } },
        { codeExecutionResult: { outcome: "OUTCOME_OK", output: "4\n" } },
        { text: "Four" },
      ]);
    },
  };
  const names = ["responses", "messages", "gemini"] as const;
  const pairs = names.flatMap((source) =>
    names.filter((target) => target !== source).map((target) => [source, target] as const),
  );

  test.each(pairs)("%s clients can run it on %s and see code and output", (source, target) => {
    const { body, tool } = tools[source];
    const { payload, droppedFields } = convert(source, target, { ...body, tools: [tool] });
    expect(payload.tools).toEqual([tools[target].tool]);
    expect(droppedFields).toEqual([]);
    expected[source](reply(target, source, answers[target]));
  });

  test("a Claude shell command and its failure stay visible to a Responses client", () => {
    const { output } = reply("messages", "responses", {
      content: [
        {
          type: "server_tool_use",
          id: "s1",
          name: "bash_code_execution",
          input: { command: "cat x" },
        },
        {
          type: "bash_code_execution_tool_result",
          tool_use_id: "s1",
          content: {
            type: "bash_code_execution_result",
            stdout: "",
            stderr: "no such file",
            return_code: 1,
            content: [],
          },
        },
        {
          type: "server_tool_use",
          id: "s2",
          name: "bash_code_execution",
          input: { command: "sleep 9" },
        },
        {
          type: "bash_code_execution_tool_result",
          tool_use_id: "s2",
          content: {
            type: "bash_code_execution_tool_result_error",
            error_code: "execution_time_exceeded",
          },
        },
      ],
      stop_reason: "end_turn",
    });
    expect(output).toMatchObject([
      { code: "cat x", status: "failed", outputs: [{ logs: "no such file" }] },
      { code: "sleep 9", status: "failed", outputs: [{ logs: "execution_time_exceeded" }] },
    ]);
  });

  test("a Claude stream becomes one Responses item with the code and its output", () => {
    const events = stream("messages", "responses", [
      { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "server_tool_use", id: "s1", name: "code_execution", input: {} },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"code":"print(' },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '2+2)"}' },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: answers.messages.content[1] && {
          ...answers.messages.content[1],
          tool_use_id: "s1",
        },
      },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Four" } },
      { type: "content_block_stop", index: 2 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ]);
    expected.responses(events.at(-1)!.response);
    expect(
      events
        .filter(({ type }) => type === "response.output_item.added")
        .map(({ item }) => [item.type, item.status]),
    ).toEqual([
      ["code_interpreter_call", "in_progress"],
      ["message", "in_progress"],
    ]);
  });

  test("a Gemini stream becomes ordered Claude blocks", () => {
    const { parts } = answers.gemini.candidates[0].content;
    const frame = (part: Json, finishReason?: string): Json => ({
      candidates: [{ index: 0, content: { role: "model", parts: [part] }, finishReason }],
    });
    const events = stream("gemini", "messages", [
      frame(parts[0]),
      frame(parts[1]),
      frame(parts[2], "STOP"),
    ]);
    const starts = events.filter(({ type }) => type === "content_block_start");
    expect(starts.map(({ index, content_block: { type } }) => [index, type])).toEqual([
      [0, "server_tool_use"],
      [1, "code_execution_tool_result"],
      [2, "text"],
    ]);
    expect(starts[1]!.content_block.tool_use_id).toBe(starts[0]!.content_block.id);
    expect(events.find(({ delta }) => delta?.partial_json)!.delta.partial_json).toBe(
      '{"code":"print(2+2)"}',
    );
  });

  test("code that never returned is reported as incomplete", () => {
    const { output } = reply("gemini", "responses", {
      candidates: [
        {
          content: { parts: [answers.gemini.candidates[0].content.parts[0]] },
          finishReason: "MAX_TOKENS",
        },
      ],
    });
    expect(output[0]).toMatchObject({ status: "incomplete", outputs: null });
  });

  test("a converted run in the history neither blocks nor reaches the next native request", () => {
    const [item] = reply("gemini", "responses", answers.gemini).output;
    const next: Json = { input: [item, ...messages], tools: [tools.responses.tool] };
    expect(() => validateMeterableContext(next, "responses")).not.toThrow();
    expect(() =>
      validateMeterableContext(
        { ...next, input: [{ ...item, container_id: "cntr_real" }] },
        "responses",
      ),
    ).toThrow(expect.objectContaining({ code: "unmetered_context" }));
    expect(removeForeignHistory(next, "responses", { signedThinking: false })).toEqual([
      "input.code_interpreter_call",
    ]);
    expect(next.input).toEqual(messages);
  });

  test.each([
    ["a reused container", { container: "cntr_1" }],
    ["preloaded files", { container: { type: "auto", file_ids: ["file_1"] } }],
    ["a network policy", { container: { type: "auto", network_policy: { type: "allowlist" } } }],
  ])("%s cannot move to another provider", (_label, options) => {
    const tool = { type: "code_interpreter", ...options };
    expect(() => convert("responses", "messages", { input: "hi", tools: [tool] })).toThrow(loss);
  });

  test("Chat has no such tool, so the request fails instead of answering without it", () => {
    const { body, tool } = tools.messages;
    expect(() => convert("messages", "chat", { ...body, tools: [tool] })).toThrow(loss);
  });
});

describe("generated images", () => {
  const data = Buffer.from("image").toString("base64");
  const answer: Json = {
    candidates: [
      {
        index: 0,
        content: {
          role: "model",
          parts: [{ text: "Here" }, { inlineData: { mimeType: "image/png", data } }],
        },
        finishReason: "STOP",
      },
    ],
  };
  const url = `data:image/png;base64,${data}`;

  test("Chat clients can ask Gemini for one and receive it", () => {
    const { payload, droppedFields } = convert("chat", "gemini", {
      messages,
      modalities: ["text", "image"],
    });
    expect(payload.generationConfig.responseModalities).toEqual(["TEXT", "IMAGE"]);
    expect(droppedFields).toEqual([]);
    const { message } = reply("gemini", "chat", answer).choices[0];
    expect(message.content).toBe("Here");
    expect(message.images).toMatchObject([{ type: "image_url", image_url: { url } }]);
    expect(
      stream("gemini", "chat", [answer]).flatMap(({ choices }) => choices[0].delta.images ?? []),
    ).toMatchObject([{ type: "image_url", image_url: { url } }]);
  });

  test("Responses clients receive an image generation item", () => {
    const image = { type: "image_generation_call", status: "completed", result: data };
    expect(reply("gemini", "responses", answer).output[1]).toMatchObject(image);
    const events = stream("gemini", "responses", [answer]);
    expect(events.at(-1)!.response.output[1]).toMatchObject(image);
    expect(events.map(({ type }) => type)).toContain("response.image_generation_call.completed");
  });

  test("symptom: an image larger than the text buffer breaks a converted stream", () => {
    const large = "A".repeat(4 * 1024 * 1024);
    const { parts } = structuredClone(answer).candidates[0].content;
    parts[1].inlineData.data = large;
    const frame = { candidates: [{ index: 0, content: { parts }, finishReason: "STOP" }] };
    const events = stream("gemini", "responses", [frame]);
    expect(events.at(-1)!.response.output[1].result).toHaveLength(large.length);
  });

  test("symptom: an image Claude cannot carry discarded the text beside it", () => {
    expect(reply("gemini", "messages", answer).content).toEqual([{ type: "text", text: "Here" }]);
    const alone = structuredClone(answer);
    alone.candidates[0].content.parts.shift();
    expect(() => reply("gemini", "messages", alone)).toThrow(
      expect.objectContaining({ status: 502, code: "conversion_loss" }),
    );
  });

  test("Claude cannot carry one, so asking for it fails before any upstream call", () => {
    const body = { contents, generationConfig: { responseModalities: ["IMAGE"] } };
    expect(() => convert("gemini", "messages", body)).toThrow(loss);
  });
});

test("Chat verbosity reaches Responses and is reported where no equivalent exists", () => {
  const { payload, droppedFields } = convert("chat", "responses", { messages, verbosity: "low" });
  expect(payload.text).toEqual({ verbosity: "low" });
  expect(droppedFields).toEqual([]);
  expect(convert("chat", "messages", { messages, verbosity: "low" }).droppedFields).toEqual([
    "verbosity",
  ]);
});

test("property: Gemini scores stay with their text across Unicode part boundaries in Responses", () => {
  const tokens = ["é", "茶", "🌟", "!"];
  const chosenCandidates = tokens.map((token, i) => ({ token, logProbability: -(i + 1) }));
  for (let cut = 1; cut < tokens.length; cut++) {
    const groups = [tokens.slice(0, cut), tokens.slice(cut)];
    const body = {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { text: "", thought: false },
              ...groups.map((group) => ({ text: group.join("") })),
            ],
          },
          logprobsResult: { chosenCandidates },
          finishReason: "STOP",
        },
      ],
    };
    const expected = groups.map((group) => [group.join(""), group]);
    const scores = (item: Json) => (item.logprobs ?? []).map((entry: Json) => entry.token);
    const output = reply("gemini", "responses", body).output;
    expect(
      output.flatMap((message: Json) =>
        message.content.map((part: Json) => [part.text, scores(part)]),
      ),
    ).toEqual(expected);
    const events = stream("gemini", "responses", [body]);
    expect(
      events
        .filter((event) => event.type === "response.output_text.delta" && event.delta)
        .map((event) => [event.delta, scores(event)]),
    ).toEqual(expected);
    expect(scores(events.at(-1)!.response.output[0].content[0])).toEqual(tokens);
  }
});
