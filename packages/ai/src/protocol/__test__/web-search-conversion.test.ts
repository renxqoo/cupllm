import { describe, expect, test } from "bun:test";
import type { Protocol } from "../../values/vocabulary.ts";
import type { ConversionMode } from "../ir/request.ts";
import { decodeRequest, encodeRequest } from "../convert/request.ts";
import { decodeResponse, encodeResponse } from "../convert/response.ts";
import { SSEParser } from "../wire/sse.ts";
import { StreamTranslator } from "../convert/stream.ts";

type Json = Record<string, ReturnType<typeof JSON.parse>>;

const loss = expect.objectContaining({ status: 422, code: "conversion_loss" });
const dialects = {
  chat: "openai",
  responses: "openai",
  messages: "anthropic",
  gemini: "gemini",
} as const;

function convert(source: Protocol, target: Protocol, body: Json, mode: ConversionMode = "compat") {
  const droppedFields: string[] = [];
  const request = decodeRequest(body, source, { mode });
  const payload = encodeRequest(request, target, "m", { mode, droppedFields }) as Json;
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
  chunks.push(...translator.finalize());
  return new SSEParser()
    .feed(Buffer.concat(chunks), true)
    .filter((event) => event.data !== "[DONE]")
    .map((event) => JSON.parse(event.data));
}

const ask = [{ role: "user", content: "news" }];
const place = { type: "approximate", city: "Paris", country: "FR" };

describe("web search requests", () => {
  test("symptom: a Responses web search cannot run on Claude", () => {
    const { payload, droppedFields } = convert("responses", "messages", {
      input: ask,
      max_tool_calls: 3,
      tool_choice: { type: "web_search" },
      tools: [
        { type: "web_search", user_location: place, filters: { allowed_domains: ["example.com"] } },
        { type: "function", name: "f", parameters: { type: "object" } },
      ],
    });
    expect(payload.tools).toHaveLength(2);
    expect(payload.tools).toContainEqual({
      type: "web_search_20250305",
      name: "web_search",
      max_uses: 3,
      allowed_domains: ["example.com"],
      user_location: place,
    });
    expect(payload.tool_choice).toEqual({ type: "tool", name: "web_search" });
    expect(droppedFields).toEqual([]);
  });

  test("symptom: a Claude web search cannot run on Responses", () => {
    const { payload } = convert(
      "messages",
      "responses",
      {
        max_tokens: 9,
        messages: ask,
        tools: [
          {
            type: "web_search_20250305",
            name: "web_search",
            max_uses: 2,
            blocked_domains: ["bad.example"],
          },
        ],
      },
      "strict",
    );
    expect(payload.tools).toEqual([
      { type: "web_search", filters: { blocked_domains: ["bad.example"] } },
    ]);
    expect(payload.max_tool_calls).toBe(2);
  });

  test("symptom: Chat web_search_options answers without searching on other protocols", () => {
    const body = {
      messages: ask,
      web_search_options: {
        user_location: { type: "approximate", approximate: { city: "Paris", country: "FR" } },
      },
    };
    expect(convert("chat", "messages", body, "strict").payload.tools).toEqual([
      { type: "web_search_20250305", name: "web_search", user_location: place },
    ]);
    expect(convert("chat", "responses", body, "strict").payload.tools).toEqual([
      { type: "web_search", user_location: place },
    ]);
    const gemini = convert("chat", "gemini", body);
    expect(gemini.payload.tools).toEqual([{ googleSearch: {} }]);
    expect(gemini.droppedFields).toEqual(["tools.web_search.user_location"]);
  });

  test("symptom: Gemini googleSearch cannot run on other protocols", () => {
    for (const tool of [{ googleSearch: {} }, { google_search: {} }]) {
      const body = { contents: [{ role: "user", parts: [{ text: "news" }] }], tools: [tool] };
      expect(convert("gemini", "messages", body, "strict").payload.tools).toEqual([
        { type: "web_search_20250305", name: "web_search" },
      ]);
      expect(convert("gemini", "chat", body, "strict").payload.web_search_options).toEqual({});
    }
  });

  test("a search limit or domain filter is never silently widened", () => {
    for (const limit of [{ max_uses: 1 }, { allowed_domains: ["example.com"] }])
      for (const target of ["chat", "gemini"] as const)
        expect(() =>
          convert("messages", target, {
            max_tokens: 9,
            messages: ask,
            tools: [{ type: "web_search_20250305", name: "web_search", ...limit }],
          }),
        ).toThrow(loss);
  });

  test("symptom: a search-only request ignores tool_choice on Chat and Gemini", () => {
    const body = (tool_choice: string) => ({
      input: ask,
      tools: [{ type: "web_search" }],
      tool_choice,
    });
    for (const target of ["chat", "gemini"] as const) {
      const off = convert("responses", target, body("none")).payload;
      expect(off.web_search_options, target).toBeUndefined();
      expect(off.tools, target).toBeUndefined();
      expect(off.toolConfig, target).toBeUndefined();
      expect(() => convert("responses", target, body("required")), target).toThrow(loss);
    }
    const auto = convert("responses", "gemini", body("auto")).payload;
    expect(auto.tools).toEqual([{ googleSearch: {} }]);
    expect(auto.toolConfig).toBeUndefined();
  });

  test("other hosted tools stay rejected", () => {
    expect(() =>
      convert("responses", "messages", { input: ask, tools: [{ type: "file_search" }] }),
    ).toThrow(loss);
    expect(() =>
      convert("messages", "responses", {
        max_tokens: 9,
        messages: ask,
        tools: [{ type: "web_fetch_20250910", name: "web_fetch" }],
      }),
    ).toThrow(loss);
  });

  test("symptom: a conversation that already searched cannot continue on another protocol", () => {
    const responses = convert("responses", "messages", {
      input: [
        ...ask,
        {
          type: "web_search_call",
          id: "ws_1",
          status: "completed",
          action: { type: "search", query: "q" },
        },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "b" }] },
        { role: "user", content: "c" },
      ],
    });
    expect(responses.payload.messages[1].content).toEqual([{ type: "text", text: "b" }]);
    expect(responses.droppedFields).toEqual(["input.web_search_call"]);
    const messages = convert("messages", "chat", {
      max_tokens: 9,
      messages: [
        ...ask,
        {
          role: "assistant",
          content: [
            { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } },
            { type: "web_search_tool_result", tool_use_id: "s1", content: [] },
            { type: "text", text: "b" },
          ],
        },
        { role: "user", content: "c" },
      ],
    });
    expect(messages.payload.messages[1].content).toEqual([{ type: "text", text: "b" }]);
    expect(messages.droppedFields).toEqual([
      "content.server_tool_use",
      "content.web_search_tool_result",
    ]);
  });
});

const url = "https://news.example/a";
const claudeSearch = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude",
  content: [
    { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } },
    {
      type: "web_search_tool_result",
      tool_use_id: "s1",
      content: [{ type: "web_search_result", url, title: "News", encrypted_content: "x" }],
    },
    { type: "text", text: "😀 " },
    {
      type: "text",
      text: "cited",
      citations: [
        {
          type: "web_search_result_location",
          url,
          title: "News",
          encrypted_index: "e",
          cited_text: "c",
        },
      ],
    },
  ],
  stop_reason: "end_turn",
  usage: { input_tokens: 5, output_tokens: 7, server_tool_use: { web_search_requests: 1 } },
};
const claudeSearchEvents = [
  { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 1 } } },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "server_tool_use", id: "s1", name: "web_search", input: {} },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: '{"query":' },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: '"q"}' },
  },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: claudeSearch.content[1] },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "😀 " } },
  { type: "content_block_stop", index: 2 },
  {
    type: "content_block_start",
    index: 3,
    content_block: { type: "text", text: "", citations: [] },
  },
  {
    type: "content_block_delta",
    index: 3,
    delta: { type: "citations_delta", citation: claudeSearch.content[3]!.citations![0] },
  },
  { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "cited" } },
  { type: "content_block_stop", index: 3 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 7, server_tool_use: { web_search_requests: 1 } },
  },
  { type: "message_stop" },
];

function points(text: string, citation: Json): string {
  return [...text].slice(citation.start_index, citation.end_index).join("");
}

describe("web search replies", () => {
  test("symptom: a Claude search answer fails for a Chat client", () => {
    const { message } = reply("messages", "chat", claudeSearch).choices[0];
    expect(message.content).toBe("😀 cited");
    expect(message.annotations).toHaveLength(1);
    expect(message.annotations[0]).toMatchObject({
      type: "url_citation",
      url_citation: { url, title: "News" },
    });
    expect(points(message.content, message.annotations[0].url_citation)).toBe("cited");
  });

  test("symptom: a Claude search answer fails for a Responses client", () => {
    const { output } = reply("messages", "responses", claudeSearch);
    expect(output[0]).toMatchObject({
      type: "web_search_call",
      status: "completed",
      action: { type: "search", query: "q" },
    });
    const parts = output
      .filter((item: Json) => item.type === "message")
      .flatMap((item: Json) => item.content);
    const cited = parts.find((part: Json) => part.annotations.length);
    expect(cited.annotations).toHaveLength(1);
    expect(points(cited.text, cited.annotations[0])).toBe("cited");
    expect(parts.map((part: Json) => part.text).join("")).toBe("😀 cited");
  });

  test("symptom: a Claude search answer fails for a Gemini client", () => {
    const candidate = reply("messages", "gemini", claudeSearch).candidates[0];
    expect(candidate.groundingMetadata).toEqual({
      webSearchQueries: ["q"],
      groundingChunks: [{ web: { uri: url, title: "News" } }],
      groundingSupports: [
        { segment: { startIndex: 5, endIndex: 10, text: "cited" }, groundingChunkIndices: [0] },
      ],
    });
  });

  test("symptom: a streamed Claude search answer loses its sources", () => {
    const chat = stream("messages", "chat", claudeSearchEvents);
    const deltas = chat.flatMap((event) => event.choices.map((choice: Json) => choice.delta));
    const answer = deltas.map((delta) => delta.content ?? "").join("");
    const annotations = deltas.flatMap((delta) => delta.annotations ?? []);
    expect(annotations).toHaveLength(1);
    expect(points(answer, annotations[0].url_citation)).toBe("cited");

    const completed = stream("messages", "responses", claudeSearchEvents).find(
      (event) => event.type === "response.completed",
    )!.response;
    expect(completed.output[0]).toMatchObject({
      type: "web_search_call",
      action: { type: "search", query: "q" },
    });
    const texts = completed.output
      .filter((item: Json) => item.type === "message")
      .flatMap((item: Json) => item.content);
    const cited = texts.filter((part: Json) => part.annotations.length);
    expect(cited).toHaveLength(1);
    expect(points(cited[0].text, cited[0].annotations[0])).toBe("cited");

    const last = stream("messages", "gemini", claudeSearchEvents).findLast(
      (event) => event.candidates?.[0]?.groundingMetadata,
    )!;
    expect(last.candidates[0].groundingMetadata.groundingSupports).toEqual([
      { segment: { startIndex: 5, endIndex: 10, text: "cited" }, groundingChunkIndices: [0] },
    ]);
  });

  test("every streamed Responses output item is opened, closed and listed at the same index", () => {
    const events = stream("messages", "responses", claudeSearchEvents);
    const items = (type: string) =>
      events
        .filter((event) => event.type === type)
        .map((event) => [event.output_index, event.item.type, event.item.id]);
    const added = items("response.output_item.added");
    expect(added.map(([, type]) => type)).toContain("web_search_call");
    expect(items("response.output_item.done").sort()).toEqual([...added].sort());
    const { output } = events.find((event) => event.type === "response.completed")!.response;
    expect(output.map((item: Json, index: number) => [index, item.type, item.id])).toEqual(
      [...added].sort((a, b) => a[0] - b[0]),
    );
  });

  const openaiText = {
    type: "output_text",
    text: "😀 cited",
    annotations: [{ type: "url_citation", start_index: 2, end_index: 7, url, title: "News" }],
  };
  const openaiSearch = {
    id: "resp_1",
    status: "completed",
    output: [
      {
        type: "web_search_call",
        id: "ws_1",
        status: "completed",
        action: { type: "search", query: "q" },
      },
      { type: "message", id: "msg_1", role: "assistant", content: [openaiText] },
    ],
    usage: { input_tokens: 5, output_tokens: 7, total_tokens: 12 },
  };
  const openaiEvents = [
    { type: "response.created", response: { id: "resp_1", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...openaiSearch.output[0], status: "in_progress" },
    },
    { type: "response.web_search_call.completed", output_index: 0, item_id: "ws_1" },
    { type: "response.output_item.done", output_index: 0, item: openaiSearch.output[0] },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: { type: "message", id: "msg_1", role: "assistant", content: [] },
    },
    { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "😀 cited" },
    {
      type: "response.output_text.annotation.added",
      output_index: 1,
      content_index: 0,
      annotation_index: 0,
      annotation: openaiText.annotations[0],
    },
    { type: "response.output_item.done", output_index: 1, item: openaiSearch.output[1] },
    { type: "response.completed", response: openaiSearch },
  ];

  function checkMessagesSearch(content: Json[]) {
    const call = content.find((block) => block.type === "server_tool_use")!;
    expect(call).toMatchObject({ name: "web_search", input: { query: "q" } });
    const results = content.filter((block) => block.type === "web_search_tool_result");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      tool_use_id: call.id,
      content: [{ type: "web_search_result", url, title: "News" }],
    });
    expect(
      content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(""),
    ).toBe("😀 cited");
  }

  test("symptom: a Responses search answer fails for a Messages client", () => {
    checkMessagesSearch(reply("responses", "messages", openaiSearch).content);
  });

  test("symptom: a streamed Responses search answer fails for a Messages client", () => {
    const blocks: Json[] = [];
    let open: number | undefined;
    for (const event of stream("responses", "messages", openaiEvents)) {
      if (event.type === "content_block_start") {
        expect(open).toBeUndefined();
        open = event.index;
        expect(blocks[event.index]).toBeUndefined();
        blocks[event.index] = { ...event.content_block, json: "" };
      } else if (event.type === "content_block_delta") {
        expect(event.index).toBe(open);
        const block = blocks[event.index]!;
        if (event.delta.type === "text_delta") block.text += event.delta.text;
        if (event.delta.type === "input_json_delta") block.json += event.delta.partial_json;
      } else if (event.type === "content_block_stop") {
        expect(event.index).toBe(open);
        open = undefined;
      }
    }
    expect(open).toBeUndefined();
    checkMessagesSearch(
      blocks.map((block) => (block.json ? { ...block, input: JSON.parse(block.json) } : block)),
    );
  });

  const gemini = {
    candidates: [
      {
        index: 0,
        content: { role: "model", parts: [{ text: "😀 cited" }] },
        finishReason: "STOP",
        groundingMetadata: {
          webSearchQueries: ["q"],
          groundingChunks: [{ web: { uri: url, title: "News" } }],
          groundingSupports: [
            { segment: { startIndex: 5, endIndex: 10, text: "cited" }, groundingChunkIndices: [0] },
          ],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7, totalTokenCount: 12 },
  };

  test("symptom: Gemini grounding sources never reach the client", () => {
    const { message } = reply("gemini", "chat", gemini).choices[0];
    expect(message.annotations).toHaveLength(1);
    expect(message.annotations[0].url_citation.url).toBe(url);
    expect(points(message.content, message.annotations[0].url_citation)).toBe("cited");
    const deltas = stream("gemini", "chat", [gemini]).flatMap((event) =>
      event.choices.map((choice: Json) => choice.delta),
    );
    const annotations = deltas.flatMap((delta) => delta.annotations ?? []);
    expect(annotations).toHaveLength(1);
    expect(points("😀 cited", annotations[0].url_citation)).toBe("cited");
    checkMessagesSearch(reply("gemini", "messages", gemini).content);
  });

  test("symptom: Chat citations fail for a Messages client", () => {
    const { content } = reply("chat", "messages", {
      id: "c1",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: "cited",
            annotations: [
              {
                type: "url_citation",
                url_citation: { start_index: 0, end_index: 5, url, title: "News" },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    });
    expect(content.map((block: Json) => block.type)).toEqual([
      "server_tool_use",
      "web_search_tool_result",
      "text",
    ]);
    expect(content[1].tool_use_id).toBe(content[0].id);
    expect(content[1].content[0].url).toBe(url);
  });
});
