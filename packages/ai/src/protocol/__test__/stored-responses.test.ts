import { describe, expect, test } from "bun:test";
import {
  continueResponseRequest,
  createStoredResponseStream,
  parseProviderJson,
  readResponseContinuation,
  storeUnaryResponse,
  stringifyExact,
} from "../../index.ts";

const identity = {
  id: "resp_new",
  previousResponseId: "resp_old",
  conversationId: null,
  background: false,
  store: true,
};
const plain = { conversationId: undefined, background: false };
const encode = (text: string) => new TextEncoder().encode(text);
const message = (text: string) => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text }],
});

async function relay(chunks: readonly Uint8Array[], save: (response: object) => Promise<boolean>) {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(source.pipeThrough(createStoredResponseStream(identity, save))).text();
}

describe("reading a continuation request", () => {
  test("responses are stored unless the client opts out, and the upstream never stores a copy", () => {
    expect(readResponseContinuation({ input: "a" })).toEqual({
      ...plain,
      previousResponseId: undefined,
      store: true,
      body: { input: "a" },
    });
    expect(
      readResponseContinuation({ input: "a", store: true, previous_response_id: "resp_1" }),
    ).toEqual({
      ...plain,
      previousResponseId: "resp_1",
      store: true,
      body: { input: "a", store: false },
    });
    expect(readResponseContinuation({ input: "a", store: false }).store).toBe(false);
  });

  test.each([
    ["a non-boolean store", { store: "yes" }],
    ["an empty previous ID", { previous_response_id: "" }],
    ["a previous ID with a conversation", { previous_response_id: "r", conversation: "c" }],
  ])("rejects %s", (_label, body) => {
    expect(() => readResponseContinuation(body)).toThrow(
      expect.objectContaining({ status: 400, code: "invalid_request" }),
    );
  });
});

test("history keeps the order of turns and leaves out what another upstream cannot verify", () => {
  const { body, historyLength } = continueResponseRequest({ model: "m", input: "three" }, [
    {
      input: [{ role: "user", content: "one" }],
      response: {
        output: [
          { type: "reasoning", id: "rs_1", summary: [] },
          { type: "reasoning", id: "rs_2", summary: [], encrypted_content: "sealed" },
          { id: "msg_1", ...message("two") },
        ],
      },
    },
  ]);
  expect(historyLength).toBe(3);
  expect(body).toEqual({
    model: "m",
    input: [
      { role: "user", content: "one" },
      { type: "reasoning", id: "rs_2", summary: [], encrypted_content: "sealed" },
      message("two"),
      { type: "message", role: "user", content: [{ type: "input_text", text: "three" }] },
    ],
  });
});

test("numbers beyond double precision survive storage and continuation", () => {
  const input = `{"input":[{"type":"function_call_output","call_id":"c","output":[{"n":12345678901234567890.5}]}]}`;
  const turn = parseProviderJson(input) as { input: unknown[] };
  const { body } = continueResponseRequest({ input: "next" }, [
    { input: turn.input, response: {} },
  ]);
  expect(stringifyExact(body)).toContain("12345678901234567890.5");
});

describe("rewriting the response identity", () => {
  test("every streamed snapshot carries the stored ID even when frames are split mid-event", async () => {
    const wire = encode(
      [
        `event: response.created\ndata: {"type":"response.created","response":{"id":"up","output":[]}}\n\n`,
        `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"é \\"response\\""}\n\n`,
        `event: response.completed\ndata: {"type":"response.completed","response":{"id":"up","output":[${JSON.stringify(message("é"))}]}}\n\n`,
      ].join(""),
    );
    const saved: object[] = [];
    const text = await relay(
      Array.from({ length: Math.ceil(wire.length / 7) }, (_, i) => wire.slice(i * 7, i * 7 + 7)),
      async (response) => saved.push(response) > 0,
    );
    expect(text).not.toContain('"id":"up"');
    expect(text).toContain(`"delta":"é \\"response\\""`);
    expect(saved).toEqual([
      {
        id: "resp_new",
        previous_response_id: "resp_old",
        store: true,
        output: [message("é")],
      },
    ]);
  });

  test("the client only sees the final event after the turn is saved", async () => {
    let release!: (saved: boolean) => void;
    const saving = new Promise<boolean>((resolve) => (release = resolve));
    const stream = createStoredResponseStream(identity, () => saving);
    const writer = stream.writable.getWriter();
    void writer.write(
      encode(`data: {"type":"response.completed","response":{"id":"up","output":[]}}\n\n`),
    );
    const reader = stream.readable.getReader();
    let delivered = false;
    const read = reader.read().then((result) => {
      delivered = true;
      return result;
    });
    await Bun.sleep(5);
    expect(delivered).toBe(false);
    release(true);
    expect(new TextDecoder().decode((await read).value)).toContain("resp_new");
    await reader.cancel();
  });

  test("a failed save still delivers the answer and says it was not stored", async () => {
    const response = await storeUnaryResponse(
      { id: "up", output: [] },
      identity,
      async () => false,
    );
    expect(response).toEqual({
      id: "resp_new",
      previous_response_id: "resp_old",
      store: false,
      output: [],
    });
  });

  test("a failed response is relayed but never saved", async () => {
    const saved: object[] = [];
    const text = await relay(
      [encode(`data: {"type":"response.failed","response":{"id":"up","error":{"code":"x"}}}\n\n`)],
      async (response) => saved.push(response) > 0,
    );
    expect(text).toContain("resp_new");
    expect(saved).toEqual([]);
  });
});
