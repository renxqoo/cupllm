import { encodeSSE, SSEParser } from "../../packages/ai/src/protocol/wire/sse.ts";
import type { Protocol } from "../../packages/ai/src/values/index.ts";
import type { Random } from "./random.ts";

export type Json = ReturnType<typeof JSON.parse>;

type TextSegment = { kind: "text" | "thought"; text: string };
type ToolSegment = { kind: "tool"; id: string; name: string; args: Record<string, unknown> };
export type Segment = TextSegment | ToolSegment;
export type Tokens = { input: number; cached: number; output: number; reasoning: number };
export type Finish = "stop" | "length" | "tool";
export type Answer = { segments: Segment[]; tokens: Tokens; finish: Finish };
export type Reading = {
  text: string;
  thought: string;
  tools: { id: string; name: string; args: Json }[];
  usage: { input: number; cached: number; output: number } | null;
  finish: string | null;
};

const words = ["alpha", " beta", "中文", "🌍", "\n", " SECRET", "é", "👩‍👩‍👧", " ok."];

const finishes: Record<Exclude<Protocol, "responses">, Record<Finish, string>> = {
  chat: { stop: "stop", length: "length", tool: "tool_calls" },
  messages: { stop: "end_turn", length: "max_tokens", tool: "tool_use" },
  gemini: { stop: "STOP", length: "MAX_TOKENS", tool: "STOP" },
};

function joined(segments: readonly Segment[], kind: TextSegment["kind"]): string {
  return segments.map((segment) => (segment.kind === kind ? segment.text : "")).join("");
}

function isTool(segment: Segment): segment is ToolSegment {
  return segment.kind === "tool";
}

function randomSegments(random: Random, protocol: Protocol): Segment[] {
  const text = () => random.times(1, 5, () => random.pick(words)).join("");
  let tools = 0;
  const segments: Segment[] = [];
  for (const segment of random.times(1, 5, (): Segment => {
    if (!random.chance(0.3)) return { kind: random.chance(0.3) ? "thought" : "text", text: text() };
    const args = random.chance(0.2) ? {} : { q: text(), n: random.int(0, 999) };
    return { kind: "tool", id: `call_${tools}`, name: `fn_${tools++}`, args };
  })) {
    const last = segments.at(-1);
    if (last && !isTool(last) && !isTool(segment) && last.kind === segment.kind)
      last.text += segment.text;
    else segments.push(segment);
  }
  if (protocol !== "chat") return segments;
  return [
    ...(["thought", "text"] as const)
      .map((kind): Segment => ({ kind, text: joined(segments, kind) }))
      .filter((segment) => !isTool(segment) && segment.text),
    ...segments.filter(isTool),
  ];
}

export function randomAnswer(random: Random, protocol: Protocol): Answer {
  const segments = randomSegments(random, protocol);
  const output = random.int(1, 500);
  const input = random.pick([0, random.int(1, 900)]);
  const cached = random.pick([0, random.int(1, 900)]);
  return {
    segments,
    tokens: {
      input: input + cached === 0 ? 1 : input,
      cached,
      output,
      reasoning: protocol === "messages" ? 0 : random.pick([0, random.int(0, output)]),
    },
    finish: segments.some(isTool) ? "tool" : random.chance(0.15) ? "length" : "stop",
  };
}

function usageBody(protocol: Protocol, { input, cached, output, reasoning }: Tokens): Json {
  const prompt = input + cached;
  switch (protocol) {
    case "chat":
      return {
        prompt_tokens: prompt,
        completion_tokens: output,
        total_tokens: prompt + output,
        prompt_tokens_details: { cached_tokens: cached },
        completion_tokens_details: { reasoning_tokens: reasoning },
      };
    case "responses":
      return {
        input_tokens: prompt,
        output_tokens: output,
        total_tokens: prompt + output,
        input_tokens_details: { cached_tokens: cached },
        output_tokens_details: { reasoning_tokens: reasoning },
      };
    case "messages":
      return { input_tokens: input, cache_read_input_tokens: cached, output_tokens: output };
    case "gemini":
      return {
        promptTokenCount: prompt,
        cachedContentTokenCount: cached,
        candidatesTokenCount: output - reasoning,
        thoughtsTokenCount: reasoning,
        totalTokenCount: prompt + output,
      };
  }
}

function geminiPart(segment: Segment, text?: string): Json {
  if (isTool(segment))
    return { functionCall: { id: segment.id, name: segment.name, args: segment.args } };
  return { text: text ?? segment.text, ...(segment.kind === "thought" ? { thought: true } : {}) };
}

function responsesItem(segment: Segment, index: number): Json {
  if (isTool(segment))
    return {
      type: "function_call",
      id: `fc_${index}`,
      call_id: segment.id,
      name: segment.name,
      arguments: JSON.stringify(segment.args),
      status: "completed",
    };
  if (segment.kind === "thought")
    return {
      type: "reasoning",
      id: `rs_${index}`,
      summary: [{ type: "summary_text", text: segment.text }],
    };
  return {
    type: "message",
    id: `msg_${index}`,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: segment.text, annotations: [] }],
  };
}

export function unaryAnswer(protocol: Protocol, { segments, tokens, finish }: Answer): Json {
  const usage = usageBody(protocol, tokens);
  switch (protocol) {
    case "chat": {
      const thought = joined(segments, "thought");
      const calls = segments.filter(isTool).map(({ id, name, args }) => ({
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      }));
      const message = {
        role: "assistant",
        content: joined(segments, "text") || null,
        ...(thought ? { reasoning_content: thought } : {}),
        ...(calls.length ? { tool_calls: calls } : {}),
      };
      return {
        id: "r",
        choices: [{ index: 0, message, finish_reason: finishes.chat[finish] }],
        usage,
      };
    }
    case "messages":
      return {
        id: "r",
        type: "message",
        role: "assistant",
        content: segments.map((segment) =>
          isTool(segment)
            ? { type: "tool_use", id: segment.id, name: segment.name, input: segment.args }
            : segment.kind === "thought"
              ? { type: "thinking", thinking: segment.text, signature: "sig" }
              : { type: "text", text: segment.text },
        ),
        stop_reason: finishes.messages[finish],
        usage,
      };
    case "gemini":
      return {
        candidates: [
          {
            index: 0,
            content: { role: "model", parts: segments.map((segment) => geminiPart(segment)) },
            finishReason: finishes.gemini[finish],
          },
        ],
        usageMetadata: usage,
      };
    case "responses":
      return {
        id: "r",
        object: "response",
        status: finish === "length" ? "incomplete" : "completed",
        incomplete_details: finish === "length" ? { reason: "max_output_tokens" } : null,
        output: segments.map(responsesItem),
        usage,
      };
  }
}

function pieces(random: Random, text: string): string[] {
  const characters = [...text];
  const parts: string[] = [];
  for (let start = 0; start < characters.length;) {
    const end = start + random.int(1, 5);
    parts.push(characters.slice(start, end).join(""));
    start = end;
  }
  return parts.length ? parts : [""];
}

function chatEvents(random: Random, { segments, tokens, finish }: Answer): Json[] {
  const chunk = (delta: Json, finish_reason: string | null = null) => ({
    id: "r",
    choices: [{ index: 0, delta, finish_reason }],
  });
  let calls = 0;
  const events = segments.flatMap((segment) => {
    if (!isTool(segment))
      return pieces(random, segment.text).map((text) =>
        chunk(segment.kind === "thought" ? { reasoning_content: text } : { content: text }),
      );
    const index = calls++;
    const { id, name } = segment;
    return [
      chunk({ tool_calls: [{ index, id, type: "function", function: { name, arguments: "" } }] }),
      ...pieces(random, JSON.stringify(segment.args)).map((args) =>
        chunk({ tool_calls: [{ index, function: { arguments: args } }] }),
      ),
    ];
  });
  return [
    chunk({ role: "assistant", content: "" }),
    ...events,
    chunk({}, finishes.chat[finish]),
    { id: "r", choices: [], usage: usageBody("chat", tokens) },
    "[DONE]",
  ];
}

function messagesEvents(random: Random, { segments, tokens, finish }: Answer): Json[] {
  const start = { ...usageBody("messages", tokens), output_tokens: Math.min(1, tokens.output) };
  const blocks = segments.flatMap((segment, index) => {
    const tool = isTool(segment);
    const content_block = tool
      ? { type: "tool_use", id: segment.id, name: segment.name, input: {} }
      : segment.kind === "thought"
        ? { type: "thinking", thinking: "", signature: "" }
        : { type: "text", text: "" };
    const delta = (text: string) =>
      tool
        ? { type: "input_json_delta", partial_json: text }
        : segment.kind === "thought"
          ? { type: "thinking_delta", thinking: text }
          : { type: "text_delta", text };
    const deltas: Json[] = pieces(random, tool ? JSON.stringify(segment.args) : segment.text).map(
      delta,
    );
    if (segment.kind === "thought") deltas.push({ type: "signature_delta", signature: "sig" });
    return [
      { type: "content_block_start", index, content_block },
      ...deltas.map((item) => ({ type: "content_block_delta", index, delta: item })),
      { type: "content_block_stop", index },
    ];
  });
  return [
    {
      type: "message_start",
      message: { id: "r", type: "message", role: "assistant", content: [], usage: start },
    },
    ...blocks,
    {
      type: "message_delta",
      delta: { stop_reason: finishes.messages[finish] },
      usage: { output_tokens: tokens.output },
    },
    { type: "message_stop" },
  ];
}

function geminiEvents(random: Random, { segments, tokens, finish }: Answer): Json[] {
  const content = (parts: Json[]) => ({ index: 0, content: { role: "model", parts } });
  return [
    ...segments.flatMap((segment) =>
      (isTool(segment) ? [""] : pieces(random, segment.text)).map((text) => ({
        candidates: [content([geminiPart(segment, text)])],
      })),
    ),
    {
      candidates: [{ ...content([]), finishReason: finishes.gemini[finish] }],
      usageMetadata: usageBody("gemini", tokens),
    },
  ];
}

function responsesEvents(random: Random, answer: Answer): Json[] {
  const response = unaryAnswer("responses", answer);
  const items = answer.segments.flatMap((segment, output_index) => {
    const item = response.output[output_index];
    const at = { output_index, item_id: item.id };
    const added = (blank: Json) => ({
      type: "response.output_item.added",
      output_index,
      item: { ...item, ...blank },
    });
    const done = { type: "response.output_item.done", output_index, item };
    const deltas = (type: string, text: string, extra: Json = {}) =>
      pieces(random, text).map((delta) => ({ type, ...at, ...extra, delta }));
    if (isTool(segment)) {
      const type = "response.function_call_arguments";
      return [
        added({ arguments: "", status: "in_progress" }),
        ...deltas(`${type}.delta`, item.arguments),
        { type: `${type}.done`, ...at, arguments: item.arguments },
        done,
      ];
    }
    const { text } = segment;
    if (segment.kind === "thought") {
      const summary = { ...at, summary_index: 0 };
      return [
        added({ summary: [] }),
        {
          type: "response.reasoning_summary_part.added",
          ...summary,
          part: { type: "summary_text", text: "" },
        },
        ...deltas("response.reasoning_summary_text.delta", text, { summary_index: 0 }),
        { type: "response.reasoning_summary_text.done", ...summary, text },
        done,
      ];
    }
    const part = { ...at, content_index: 0 };
    return [
      added({ content: [], status: "in_progress" }),
      {
        type: "response.content_part.added",
        ...part,
        part: { type: "output_text", text: "", annotations: [] },
      },
      ...deltas("response.output_text.delta", text, { content_index: 0 }),
      { type: "response.output_text.done", ...part, text },
      { type: "response.content_part.done", ...part, part: item.content[0] },
      done,
    ];
  });
  return [
    { type: "response.created", response: { id: "r", status: "in_progress", output: [] } },
    ...items,
    {
      type: answer.finish === "length" ? "response.incomplete" : "response.completed",
      response,
    },
  ].map((event, sequence_number) => ({ ...event, sequence_number }));
}

const eventWriters = {
  chat: chatEvents,
  messages: messagesEvents,
  gemini: geminiEvents,
  responses: responsesEvents,
};

export function streamAnswer(random: Random, protocol: Protocol, answer: Answer): Buffer {
  return Buffer.concat(
    eventWriters[protocol](random, answer).map((event) => encodeSSE(event, event.type)),
  );
}

function readUsage(protocol: Protocol, usage: Json): Reading["usage"] {
  if (!usage) return null;
  switch (protocol) {
    case "chat":
      return {
        input: usage.prompt_tokens,
        cached: usage.prompt_tokens_details?.cached_tokens ?? 0,
        output: usage.completion_tokens,
      };
    case "responses":
      return {
        input: usage.input_tokens,
        cached: usage.input_tokens_details?.cached_tokens ?? 0,
        output: usage.output_tokens,
      };
    case "messages": {
      const cached = usage.cache_read_input_tokens ?? 0;
      return { input: usage.input_tokens + cached, cached, output: usage.output_tokens };
    }
    case "gemini":
      return {
        input: usage.promptTokenCount,
        cached: usage.cachedContentTokenCount ?? 0,
        output: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
      };
  }
}

function emptyReading(): Reading {
  return { text: "", thought: "", tools: [], usage: null, finish: null };
}

export function readUnaryAnswer(protocol: Protocol, body: Json): Reading {
  const reading = emptyReading();
  const tool = (id: string, name: string, args: Json) =>
    reading.tools.push({ id, name, args: typeof args === "string" ? JSON.parse(args) : args });
  if (protocol === "chat") {
    const { message, finish_reason } = body.choices[0];
    reading.text = message.content ?? "";
    reading.thought = message.reasoning_content ?? "";
    for (const call of message.tool_calls ?? [])
      tool(call.id, call.function.name, call.function.arguments);
    reading.finish = finish_reason;
    reading.usage = readUsage(protocol, body.usage);
  } else if (protocol === "messages") {
    for (const block of body.content) {
      if (block.type === "text") reading.text += block.text;
      else if (block.type === "thinking") reading.thought += block.thinking;
      else if (block.type === "tool_use") tool(block.id, block.name, block.input);
    }
    reading.finish = body.stop_reason;
    reading.usage = readUsage(protocol, body.usage);
  } else if (protocol === "gemini") {
    const [candidate] = body.candidates;
    for (const { functionCall, thought, text = "" } of candidate.content.parts) {
      if (functionCall) tool(functionCall.id, functionCall.name, functionCall.args);
      else if (thought) reading.thought += text;
      else reading.text += text;
    }
    reading.finish = candidate.finishReason;
    reading.usage = readUsage(protocol, body.usageMetadata);
  } else {
    for (const item of body.output) {
      if (item.type === "message") for (const part of item.content) reading.text += part.text ?? "";
      else if (item.type === "reasoning")
        for (const part of item.summary ?? []) reading.thought += part.text;
      else if (item.type === "function_call") tool(item.call_id, item.name, item.arguments);
    }
    reading.finish = body.status;
    reading.usage = readUsage(protocol, body.usage);
  }
  return reading;
}

function collectToolParts() {
  const parts = new Map<number, { id: string; name: string; args: string }>();
  return {
    add(index: number, piece: { id?: string; name?: string; args?: string }) {
      const part = parts.get(index) ?? { id: "", name: "", args: "" };
      part.id ||= piece.id ?? "";
      part.name += piece.name ?? "";
      part.args += piece.args ?? "";
      parts.set(index, part);
    },
    read: (): Reading["tools"] =>
      [...parts]
        .sort(([left], [right]) => left - right)
        .map(([, { id, name, args }]) => ({ id, name, args: JSON.parse(args || "{}") })),
  };
}

function readChatEvents(events: readonly Json[]): Reading {
  const reading = emptyReading();
  const tools = collectToolParts();
  for (const event of events) {
    for (const { delta, finish_reason } of event.choices ?? []) {
      reading.text += delta?.content ?? "";
      reading.thought += delta?.reasoning_content ?? "";
      for (const call of delta?.tool_calls ?? [])
        tools.add(call.index, {
          id: call.id,
          name: call.function?.name,
          args: call.function?.arguments,
        });
      reading.finish = finish_reason ?? reading.finish;
    }
    if (event.usage) reading.usage = readUsage("chat", event.usage);
  }
  return { ...reading, tools: tools.read() };
}

function readMessagesEvents(events: readonly Json[]): Reading {
  const reading = emptyReading();
  const tools = collectToolParts();
  let usage: Json = {};
  let open: number | undefined;
  let next = 0;
  for (const event of events) {
    if (event.type === "message_start") usage = event.message.usage;
    else if (event.type === "content_block_start") {
      if (open !== undefined || event.index !== next)
        throw new Error(`Block ${event.index} started while expecting block ${next}`);
      open = next++;
      const block = event.content_block;
      if (block.type === "tool_use") tools.add(event.index, { id: block.id, name: block.name });
      reading.text += block.text ?? "";
    } else if (event.type === "content_block_delta") {
      if (event.index !== open) throw new Error(`Delta for closed block ${event.index}`);
      reading.text += event.delta.text ?? "";
      reading.thought += event.delta.thinking ?? "";
      if (event.delta.partial_json !== undefined)
        tools.add(event.index, { args: event.delta.partial_json });
    } else if (event.type === "content_block_stop") {
      if (event.index !== open) throw new Error(`Block ${event.index} stopped while not open`);
      open = undefined;
    } else if (event.type === "message_delta") {
      reading.finish = event.delta.stop_reason;
      reading.usage = readUsage("messages", { ...usage, ...event.usage });
    }
  }
  if (open !== undefined) throw new Error(`Block ${open} never stopped`);
  return { ...reading, tools: tools.read() };
}

function readGeminiEvents(events: readonly Json[]): Reading {
  const candidates = events.flatMap((event) => event.candidates ?? []);
  return readUnaryAnswer("gemini", {
    candidates: [
      {
        content: { parts: candidates.flatMap((candidate: Json) => candidate.content?.parts ?? []) },
        finishReason: candidates.findLast((candidate: Json) => candidate.finishReason)
          ?.finishReason,
      },
    ],
    usageMetadata: events.findLast((event) => event.usageMetadata)?.usageMetadata,
  });
}

function readResponsesEvents(events: readonly Json[]): Reading {
  const texts = new Map<number, string>();
  let thought = "";
  let previous = -1;
  for (const event of events) {
    if (event.sequence_number <= previous)
      throw new Error(`Sequence number ${event.sequence_number} follows ${previous}`);
    previous = event.sequence_number;
    if (event.type === "response.output_text.delta")
      texts.set(event.output_index, (texts.get(event.output_index) ?? "") + event.delta);
    else if (event.type === "response.reasoning_summary_text.delta") thought += event.delta;
  }
  const text = [...texts]
    .sort(([left], [right]) => left - right)
    .map(([, value]) => value)
    .join("");
  const final = readUnaryAnswer("responses", events.at(-1).response);
  if (final.text !== text || final.thought !== thought)
    throw new Error("The final response snapshot differs from the streamed deltas");
  return final;
}

const eventReaders = {
  chat: readChatEvents,
  messages: readMessagesEvents,
  gemini: readGeminiEvents,
  responses: readResponsesEvents,
};

export function readStreamAnswer(protocol: Protocol, chunks: readonly Uint8Array[]): Reading {
  const events = new SSEParser()
    .feed(Buffer.concat([...chunks]), true)
    .filter(({ data }) => data && data !== "[DONE]")
    .map(({ data }) => JSON.parse(data));
  return eventReaders[protocol](events);
}
