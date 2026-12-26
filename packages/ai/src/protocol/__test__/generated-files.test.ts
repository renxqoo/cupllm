import { describe, expect, test } from "bun:test";
import type { Protocol } from "../../values/vocabulary.ts";
import { decodeRequest, encodeRequest } from "../convert/request.ts";
import { decodeResponse, encodeResponse } from "../convert/response.ts";
import { StreamTranslator } from "../convert/stream.ts";
import {
  createGeneratedFileStream,
  registerUnaryFiles,
  type GeneratedFileReference,
} from "../shared/generated-files.ts";
import { SSEParser } from "../wire/sse.ts";

type Json = ReturnType<typeof JSON.parse>;

const call = (code: string) => ({
  type: "server_tool_use",
  id: "srv_1",
  name: "bash_code_execution",
  input: { command: code },
});
const result = (...ids: string[]) => ({
  type: "bash_code_execution_tool_result",
  tool_use_id: "srv_1",
  content: {
    type: "bash_code_execution_result",
    stdout: "done",
    stderr: "",
    return_code: 0,
    content: ids.map((file_id) => ({ type: "bash_code_execution_output", file_id })),
  },
});
const citation = {
  type: "container_file_citation",
  container_id: "cntr_abc",
  file_id: "cfile_1",
  filename: "chart.png",
  start_index: 0,
  end_index: 4,
};

function reply(source: Protocol, target: Protocol, body: Json): Json {
  const dialect = source === "messages" ? "anthropic" : "openai";
  return encodeResponse(decodeResponse(body, source, dialect), target, "m");
}

function stream(source: Protocol, target: Protocol, events: Json[]): Json[] {
  const dialect = source === "messages" ? "anthropic" : "openai";
  const translator = new StreamTranslator(source, target, dialect, "m");
  const chunks = events.flatMap(
    (event) =>
      translator.consume({
        event: event.type,
        id: "",
        data: JSON.stringify(event),
        wire: "",
      }).chunks,
  );
  chunks.push(...translator.finalize());
  return new SSEParser(1 << 20)
    .feed(Buffer.concat(chunks), true)
    .filter((event) => event.data !== "[DONE]")
    .map((event) => JSON.parse(event.data));
}

const claudeStream = (text: string | undefined) => [
  { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: call("plot") },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: result("file_1", "file_2") },
  { type: "content_block_stop", index: 1 },
  ...(text === undefined
    ? []
    : [
        { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 2, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 2 },
      ]),
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
  { type: "message_stop" },
];

const responsesBody = {
  status: "completed",
  output: [
    { type: "code_interpreter_call", id: "ci_1", status: "completed", code: "x", outputs: [] },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "here", annotations: [citation] }],
    },
  ],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
};

describe("files written by Claude's code reach a Responses client", () => {
  test("they are cited at the end of the last message", () => {
    const { output } = reply("messages", "responses", {
      content: [
        { type: "text", text: "Plotting." },
        call("plot"),
        result("file_1"),
        { type: "text", text: "Done é" },
      ],
      stop_reason: "end_turn",
    });
    expect(output.map((item: Json) => item.type)).toEqual([
      "message",
      "code_interpreter_call",
      "message",
    ]);
    expect(output[0].content[0].annotations).toEqual([]);
    expect(output[2].content[0].annotations).toEqual([
      {
        type: "container_file_citation",
        container_id: output[1].container_id,
        file_id: "file_1",
        filename: "file_1",
        start_index: 6,
        end_index: 6,
      },
    ]);
  });

  for (const text of ["Done", undefined])
    test(`a stream ${text ? "with" : "without"} text announces each file and repeats it at the end`, () => {
      const events = stream("messages", "responses", claudeStream(text));
      const added = events.filter(
        (event) => event.type === "response.output_text.annotation.added",
      );
      expect(added.map((event) => event.annotation.file_id)).toEqual(["file_1", "file_2"]);
      const { response } = events.at(-1);
      const message = response.output.at(-1);
      expect(message.content[0]).toMatchObject({ type: "output_text", text: text ?? "" });
      expect(message.content[0].annotations).toEqual(added.map((event) => event.annotation));
      const items = events.filter((event) => event.type === "response.output_item.added");
      expect(items.map((event) => event.output_index)).toEqual([0, 1]);
      expect(added[0].output_index).toBe(1);
    });

  test("Chat and Gemini clients still receive the answer", () => {
    const body = {
      content: [call("plot"), result("file_1"), { type: "text", text: "Done" }],
      stop_reason: "end_turn",
    };
    expect(reply("messages", "chat", body).choices[0].message.content).toBe("Done");
    expect(JSON.stringify(reply("messages", "gemini", body))).toContain('"text":"Done"');
    expect(JSON.stringify(stream("messages", "gemini", claudeStream("Done")))).toContain("Done");
    expect(JSON.stringify(stream("messages", "chat", claudeStream("Done")))).toContain("Done");
  });
});

describe("files written by a Responses code interpreter reach a Claude client", () => {
  const expected = {
    type: "bash_code_execution_output",
    file_id: "cfile_1",
    container_id: "cntr_abc",
  };

  test("a complete response carries them instead of failing on the citation", () => {
    const { content } = reply("responses", "messages", responsesBody);
    expect(content.at(-1).content.content).toEqual([expected]);
    expect(content.at(-1).tool_use_id).toBe(content.at(-2).id);
  });

  test("a stream carries each file once", () => {
    const [code, message] = responsesBody.output;
    const events = stream("responses", "messages", [
      { type: "response.created", response: { id: "r", status: "in_progress" } },
      { type: "response.output_item.done", output_index: 0, item: code },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "here" },
      {
        type: "response.output_text.annotation.added",
        output_index: 1,
        content_index: 0,
        annotation_index: 0,
        annotation: citation,
      },
      { type: "response.output_item.done", output_index: 1, item: message },
      { type: "response.completed", response: responsesBody },
    ]);
    const files = events.flatMap((event) => event.content_block?.content?.content ?? []);
    expect(files).toEqual([expected]);
  });
});

test("an assistant message that cites a generated file can be sent back in strict mode", () => {
  const request = decodeRequest(
    {
      input: [
        { role: "user", content: "plot" },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "here", annotations: [citation] }],
        },
        { role: "user", content: "again" },
      ],
    },
    "responses",
    { mode: "strict" },
  );
  const payload = encodeRequest(request, "messages", "m", { mode: "strict" });
  expect(JSON.stringify(payload)).toContain("here");
});

describe("file registration", () => {
  const register =
    (seen: GeneratedFileReference[]) => async (files: readonly GeneratedFileReference[]) => {
      seen.push(...files);
      return new Map(files.filter(({ named }) => !named).map(({ id }) => [id, `${id}$&.png`]));
    };

  test("a missing name is filled in, and a client container is told apart from an upstream one", async () => {
    const body = reply("messages", "responses", {
      content: [call("plot"), result("file_1"), { type: "text", text: "Done" }],
      stop_reason: "end_turn",
    });
    const seen: GeneratedFileReference[] = [];
    const named = JSON.parse(await registerUnaryFiles(JSON.stringify(body), register(seen)));
    expect(named.output.at(-1).content[0].annotations[0].filename).toBe("file_1$&.png");
    await registerUnaryFiles(JSON.stringify(responsesBody), register(seen));
    expect(seen).toEqual([
      { id: "file_1", containerId: null, named: false },
      { id: "cfile_1", containerId: "cntr_abc", named: true },
    ]);
  });

  test("text that only looks like a file reference registers nothing", async () => {
    const seen: GeneratedFileReference[] = [];
    const text = JSON.stringify({ type: "container_file_citation", file_id: "file_of_someone" });
    const body = JSON.stringify({
      output: [
        { type: "message", content: [{ type: "output_text", text, annotations: [] }] },
        { type: "function_call", arguments: text },
        { type: "other", file_id: "file_of_someone" },
      ],
    });
    expect(await registerUnaryFiles(body, register(seen))).toBe(body);
    expect(seen).toEqual([]);
  });

  test("a stream split at every byte registers each file once, before it is delivered", async () => {
    const seen: GeneratedFileReference[] = [];
    const wire = stream("messages", "responses", claudeStream("Done"))
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join("");
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of new TextEncoder().encode(wire))
          controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    const output = await new Response(
      source.pipeThrough(createGeneratedFileStream(register(seen))),
    ).text();
    expect(seen.map(({ id }) => id)).toEqual(["file_1", "file_2"]);
    expect(output.replaceAll("$&.png", "")).toBe(wire);
    expect(output).not.toContain('"filename":"file_1"');
  });
});

describe("only files the provider wrote are registered", () => {
  const forged = { ...citation, file_id: "file_of_someone_else" };
  const output = { type: "code_execution_output", file_id: "file_of_someone_else" };
  const echoed = { tools: [{ type: "function", parameters: { default: [forged, output] } }] };
  const spoken = {
    type: "message",
    role: "assistant",
    content: [
      {
        type: "output_text",
        text: JSON.stringify(forged),
        annotations: [citation],
        metadata: forged,
      },
    ],
  };
  const register = async (json: Json) => {
    const seen: GeneratedFileReference[] = [];
    await registerUnaryFiles(JSON.stringify(json), async (files) => {
      seen.push(...files);
      return new Map();
    });
    return seen.map(({ id }) => id);
  };

  test("fields that repeat the request are ignored in a full response", async () => {
    const call = { type: "function_call", arguments: "{}", input: [forged, output] };
    expect(
      await register({
        ...echoed,
        metadata: forged,
        instructions: [forged],
        output: [call, spoken],
      }),
    ).toEqual(["cfile_1"]);
    expect(
      await register({
        ...echoed,
        content: [{ type: "tool_use", id: "t", name: "x", input: { a: output } }, result("file_1")],
      }),
    ).toEqual(["file_1"]);
  });

  for (const [name, event, ids] of [
    ["a created event", { type: "response.created", response: { ...echoed, output: [] } }, []],
    ["a completed event", { response: { ...echoed, output: [spoken] } }, ["cfile_1"]],
    ["a finished item", { item: spoken }, ["cfile_1"]],
    ["a finished part", { part: spoken.content[0] }, ["cfile_1"]],
    ["an added annotation", { annotation: citation }, ["cfile_1"]],
    ["a tool call item", { item: { type: "custom_tool_call", content: [spoken] } }, []],
    ["a result block", { content_block: result("file_1") }, ["file_1"]],
    ["a tool input block", { content_block: { type: "tool_use", content: [output] } }, []],
  ] as const)
    test(`${name} in a stream registers ${ids.length} files`, async () => {
      expect(await register(event)).toEqual([...ids]);
    });
});
