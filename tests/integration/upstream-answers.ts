import type { Json } from "./billing-accuracy-fixture.ts";

export const TEXT = "HELLO_ANSWER";
export type Reply = () => Response;
export type AnswerCase = readonly [symptom: string, reply: Reply];

const chatUsage = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 };
const tokenUsage = { input_tokens: 5, output_tokens: 5, total_tokens: 10 };

export function jsonAnswer(body: Json): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}

function eventText(event: Json): string {
  const name = event.type ? `event: ${event.type}\n` : "";
  return `${name}data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`;
}

export function sseAnswer(events: readonly Json[]): Response {
  return new Response(events.map(eventText).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

export function slowSseAnswer(events: readonly Json[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(eventText(event)));
          await Bun.sleep(60);
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function chatBody(message: Json = {}, choice: Json = {}, body: Json = {}): Json {
  return {
    id: "c",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: TEXT, ...message },
        finish_reason: "stop",
        ...choice,
      },
    ],
    usage: chatUsage,
    ...body,
  };
}

const chat = (message?: Json, choice?: Json, body?: Json) =>
  jsonAnswer(chatBody(message, choice, body));

const urlCitation = (end: number, fields: Json = {}) => ({
  type: "url_citation",
  url_citation: { start_index: 0, end_index: end, title: "t", url: "https://a.b", ...fields },
});

const call = (args: unknown, name = "f", id = "x") => ({
  index: 0,
  id,
  type: "function",
  function: { name, arguments: args },
});

function invalidUtf8(body: string): Uint8Array {
  const bytes = new TextEncoder().encode(body.replace(TEXT, `${TEXT}\u0001`));
  bytes[bytes.indexOf(1)] = 0xff;
  return bytes;
}

export const chatAnswers: readonly AnswerCase[] = [
  ["an empty error object", () => chat({}, {}, { error: {} })],
  ["a zero error code", () => chat({}, {}, { error: { code: 0, message: "" } })],
  ["an error object", () => chat({}, {}, { error: { code: "late", message: "late failure" } })],
  ["an empty finish reason", () => chat({}, { finish_reason: "" })],
  ["a failed finish reason", () => chat({}, { finish_reason: "error" })],
  ["a candidate numbered 1", () => chat({}, { index: 1 })],
  ["a candidate numbered by a string", () => chat({}, { index: "0" })],
  [
    "an unrequested second candidate",
    () =>
      jsonAnswer({
        ...chatBody(),
        choices: [0, 1].map((index) => ({ ...chatBody().choices[0], index })),
      }),
  ],
  ["an unknown annotation", () => chat({ annotations: [{ type: "foo" }] })],
  ["a citation past the text", () => chat({ annotations: [urlCitation(999)] })],
  ["a citation without a title", () => chat({ annotations: [urlCitation(3, { title: null })] })],
  ["annotations that are not a list", () => chat({ annotations: {} })],
  [
    "broken log probabilities",
    () => chat({}, { logprobs: { content: [{ token: "a", logprob: null }] } }),
  ],
  [
    "an unknown content part",
    () => chat({ content: [{ type: "text", text: TEXT }, { type: "foo" }] }),
  ],
  ["text under another part type", () => chat({ content: [{ type: "output_text", text: TEXT }] })],
  ["a refusal object", () => chat({ refusal: {} })],
  ["a refusal flag", () => chat({ refusal: false })],
  ["an object as reasoning", () => chat({ reasoning_content: { a: 1 } })],
  [
    "broken tool arguments",
    () => chat({ tool_calls: [call("{bad")] }, { finish_reason: "tool_calls" }),
  ],
  [
    "a byte that is not UTF-8",
    () =>
      new Response(invalidUtf8(JSON.stringify(chatBody())) as BodyInit, {
        headers: { "content-type": "application/json" },
      }),
  ],
  [
    "over ten thousand long decimals",
    () =>
      jsonAnswer(
        `${JSON.stringify(chatBody()).slice(0, -1)},"extra":[${Array(10_001).fill("0.12345678901234567890").join(",")}]}`,
      ),
  ],
  ["over a hundred thousand fields", () => chat({}, {}, { extra: Array(100_001).fill(1) })],
];

const chunk = (fields: Json) => ({
  id: "c",
  object: "chat.completion.chunk",
  created: 1,
  model: "m",
  ...fields,
});
const delta = (fields: Json, choice: Json = {}) =>
  chunk({ choices: [{ index: 0, delta: fields, finish_reason: null, ...choice }] });
const finish = (reason: unknown = "stop") =>
  chunk({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
const usage = chunk({ choices: [], usage: chatUsage });
const text = delta({ content: TEXT });
const done = "[DONE]";

export const chatStreams: readonly (readonly [string, readonly Json[]])[] = [
  ["no closing marker", [text, finish(), usage]],
  ["no finish reason", [text, usage, done]],
  [
    "an empty finish reason",
    [delta({ content: TEXT }, { finish_reason: "" }), finish(), usage, done],
  ],
  ["two different finish reasons", [text, finish("tool_calls"), finish(), usage, done]],
  ["text after the finish", [text, finish(), delta({ content: "TAIL" }), usage, done]],
  ["text after the usage", [text, finish(), usage, delta({ content: "TAIL" }), done]],
  [
    "a candidate numbered 1",
    [
      delta({ content: TEXT }, { index: 1 }),
      chunk({ choices: [{ index: 1, delta: {}, finish_reason: "stop" }] }),
      usage,
      done,
    ],
  ],
  [
    "an unrequested second candidate",
    [
      chunk({ choices: [0, 1].map((index) => ({ index, delta: { content: TEXT } })) }),
      finish(),
      usage,
      done,
    ],
  ],
  ["an empty error object", [{ ...text, error: {} }, finish(), usage, done]],
  ["two closing markers", [text, finish(), usage, done, done]],
  ["data after the closing marker", [text, finish(), usage, done, usage]],
  ["a line that is not JSON", [text, "ping", finish(), usage, done]],
  [
    "a citation past the text",
    [delta({ content: TEXT, annotations: [urlCitation(999)] }), finish(), usage, done],
  ],
  [
    "an unknown annotation",
    [delta({ content: TEXT, annotations: [{ type: "x" }] }), finish(), usage, done],
  ],
  [
    "broken log probabilities",
    [delta({ content: TEXT }, { logprobs: { content: [{ token: 1 }] } }), finish(), usage, done],
  ],
  [
    "broken tool arguments",
    [text, delta({ tool_calls: [call("{bad")] }), finish("tool_calls"), usage, done],
  ],
  [
    "a tool call that changes its name",
    [
      text,
      delta({ tool_calls: [call("{")] }),
      delta({ tool_calls: [call("}", "g", "y")] }),
      finish("tool_calls"),
      usage,
      done,
    ],
  ],
  ["a failed finish reason", [text, finish("error"), usage, done]],
];

const message = (content: readonly Json[], fields: Json = {}) =>
  jsonAnswer({
    id: "m",
    type: "message",
    role: "assistant",
    model: "m",
    content,
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 5 },
    ...fields,
  });
const answerBlock = { type: "text", text: TEXT };

export const messagesAnswers: readonly AnswerCase[] = [
  ["an unknown block", () => message([answerBlock, { type: "new_block", x: 1 }])],
  ["a block without text", () => message([{ type: "text", text: null }, answerBlock])],
  ["a block without a type", () => message([answerBlock, {}])],
  ["an empty error object", () => message([answerBlock], { error: {} })],
];

const messageStart = {
  type: "message_start",
  message: {
    id: "m",
    type: "message",
    role: "assistant",
    model: "m",
    content: [],
    usage: { input_tokens: 5, output_tokens: 1 },
  },
};
const blockStart = {
  type: "content_block_start",
  index: 0,
  content_block: { type: "text", text: "" },
};
const blockDelta = {
  type: "content_block_delta",
  index: 0,
  delta: { type: "text_delta", text: TEXT },
};
const blockStop = { type: "content_block_stop", index: 0 };
const messageDelta = {
  type: "message_delta",
  delta: { stop_reason: "end_turn" },
  usage: { output_tokens: 5 },
};
const messageStop = { type: "message_stop" };
const block = [messageStart, blockStart, blockDelta, blockStop];
const newDelta = { type: "new_delta", x: 1 };

export const messagesStreams: readonly (readonly [string, readonly Json[]])[] = [
  [
    "an unknown block",
    [
      ...block,
      { type: "content_block_start", index: 1, content_block: { type: "new_block" } },
      { type: "content_block_delta", index: 1, delta: newDelta },
      { type: "content_block_stop", index: 1 },
      messageDelta,
      messageStop,
    ],
  ],
  [
    "an unknown delta",
    [
      messageStart,
      blockStart,
      blockDelta,
      { type: "content_block_delta", index: 0, delta: newDelta },
      blockStop,
      messageDelta,
      messageStop,
    ],
  ],
  ["no message_stop", [...block, messageDelta]],
  ["a ping after message_stop", [...block, messageDelta, messageStop, { type: "ping" }]],
  ["a closing marker after message_stop", [...block, messageDelta, messageStop, done]],
];

const item = (part: Json = {}) => ({
  id: "i",
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: TEXT, annotations: [], ...part }],
});
const response = (output: unknown, fields: Json = {}) => ({
  id: "r",
  object: "response",
  created_at: 1,
  model: "m",
  status: "completed",
  output,
  usage: tokenUsage,
  ...fields,
});

export const responsesAnswers: readonly AnswerCase[] = [
  ["an unknown item", () => jsonAnswer(response([{ type: "new_call", id: "z" }, item()]))],
  ["an item without a type", () => jsonAnswer(response([{}, item()]))],
  [
    "a citation past the text",
    () =>
      jsonAnswer(
        response([
          item({
            annotations: [
              { type: "url_citation", start_index: 0, end_index: 999, title: "t", url: "u" },
            ],
          }),
        ]),
      ),
  ],
  ["an unknown annotation", () => jsonAnswer(response([item({ annotations: [{ type: "foo" }] })]))],
  [
    "an unknown content part",
    () => jsonAnswer(response([{ ...item(), content: [...item().content, { type: "foo" }] }])),
  ],
  ["an unknown status", () => jsonAnswer(response([item()], { status: "done" }))],
  ["an unfinished status", () => jsonAnswer(response([item()], { status: "in_progress" }))],
  ["a failed status", () => jsonAnswer(response([item()], { status: "failed" }))],
  ["an empty error object", () => jsonAnswer(response([item()], { error: {} }))],
];

function responsesEvents(final: Json, middle: readonly Json[] = [], after: readonly Json[] = []) {
  const place = { output_index: 0, content_index: 0, item_id: "i" };
  return [
    { type: "response.created", response: response([], { status: "in_progress", usage: null }) },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item(), status: "in_progress", content: [] },
    },
    {
      type: "response.content_part.added",
      ...place,
      part: { type: "output_text", text: "", annotations: [] },
    },
    { type: "response.output_text.delta", ...place, delta: TEXT },
    ...middle,
    { type: "response.output_text.done", ...place, text: TEXT },
    { type: "response.output_item.done", output_index: 0, item: item() },
    { type: "response.completed", response: final },
    ...after,
  ];
}

export const responsesStreams: readonly (readonly [string, readonly Json[]])[] = [
  ["an empty final snapshot", responsesEvents(response([]))],
  ["a shorter final snapshot", responsesEvents(response([item({ text: "HELLO" })]))],
  ["a closing marker", responsesEvents(response([item()]), [], [done])],
  ["a final status that disagrees", responsesEvents(response([item()], { status: "incomplete" }))],
  [
    "an unknown item",
    responsesEvents(response([item()]), [
      { type: "response.output_item.added", output_index: 1, item: { type: "new_call", id: "z" } },
    ]),
  ],
  [
    "an unknown annotation",
    responsesEvents(response([item()]), [
      {
        type: "response.output_text.annotation.added",
        output_index: 0,
        content_index: 0,
        annotation_index: 0,
        item_id: "i",
        annotation: { type: "foo" },
      },
    ]),
  ],
];

const gemini = (parts: readonly Json[], candidate: Json = {}) => ({
  candidates: [{ index: 0, content: { role: "model", parts }, finishReason: "STOP", ...candidate }],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 },
});

export const geminiAnswers: readonly AnswerCase[] = [
  ["an unknown part", () => jsonAnswer(gemini([{ text: TEXT }, { newPart: {} }]))],
  ["a candidate numbered 1", () => jsonAnswer(gemini([{ text: TEXT }], { index: 1 }))],
  [
    "an unrequested second candidate",
    () =>
      jsonAnswer({
        ...gemini([]),
        candidates: [0, 1].map((index) => ({ ...gemini([{ text: TEXT }]).candidates[0], index })),
      }),
  ],
  [
    "broken log probabilities",
    () => jsonAnswer(gemini([{ text: TEXT }], { logprobsResult: { chosenCandidates: [{}] } })),
  ],
  [
    "a failed finish reason",
    () => jsonAnswer(gemini([{ text: TEXT }], { finishReason: "MALFORMED_RESPONSE" })),
  ],
];

export const geminiStreams: readonly (readonly [string, readonly Json[]])[] = [
  ["an unknown part", [gemini([{ text: TEXT }, { newPart: {} }])]],
  ["a candidate numbered 1", [gemini([{ text: TEXT }], { index: 1 })]],
  ["no finish reason", [gemini([{ text: TEXT }], { finishReason: undefined }), done]],
  ["a closing marker", [gemini([{ text: TEXT }]), done]],
];

export const cutOffStream: readonly Json[] = [text];
export const failedStream: readonly Json[] = [
  text,
  { error: { code: "server_error", message: "upstream broke" } },
];
export const emptyFailure = { error: { code: "server_error", message: "upstream broke" } };
