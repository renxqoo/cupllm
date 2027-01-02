import { expect, test } from "bun:test";
import type { Operation } from "../values/vocabulary.ts";
import { mergeAdapterOverrides } from "../provider/declarative.ts";
import {
  countImageArtifacts,
  type DeclarativeProviderConfig,
  createProviderRelayStream,
  type SSEEvent,
  UpstreamStreamError,
} from "../index.ts";
import { type ErrorMatchRule } from "../provider/config.ts";

const passthrough: DeclarativeProviderConfig = {
  base_dialect: "passthrough",
  usage_dialect: "openai",
  auth: { scheme: "none" },
  endpoints: { default: { path: "/v1/chat/completions" } },
};

function relay(operation: Operation, errorRules: ErrorMatchRule[] = []) {
  return createProviderRelayStream(
    operation,
    "openai",
    mergeAdapterOverrides(passthrough, { error_rules: errorRules }),
    200,
  );
}

const sse = (data: string): SSEEvent => ({
  event: "message",
  data,
  id: "",
  wire: `data: ${data}\n\n`,
});
const frame = (body: Record<string, unknown>) => sse(JSON.stringify(body));
const done = sse("[DONE]");

test("a Completions relay forwards text and holds every frame from the finish choice onward", () => {
  const stream = relay("completions");
  expect(stream.observe(frame({ choices: [{ index: 0, text: "a" }] })).hold).toBe(false);
  expect(
    stream.observe(frame({ choices: [{ index: 0, text: "", finish_reason: "stop" }] })).hold,
  ).toBe(true);
  expect(stream.observe(done).hold).toBe(true);
  expect(stream.outputStats).toEqual({
    asciiChars: 1,
    nonAsciiChars: 0,
    chunks: 1,
    reservedTokens: 1.5,
  });
  expect(() => stream.assertComplete()).not.toThrow();
});

test("symptom: a finished relay answer was lost because the upstream kept talking after DONE", () => {
  const stream = relay("completions");
  stream.observe(frame({ choices: [{ index: 0, text: "a", finish_reason: "stop" }] }));
  stream.observe(done);
  for (const late of [
    frame({ choices: [{ index: 0, text: "late" }] }),
    frame({ error: { message: "late" } }),
    sse("not JSON"),
  ])
    expect(stream.observe(late).skip).toBe(true);
  expect(stream.outputStats.chunks).toBe(1);
  expect(() => stream.assertComplete()).not.toThrow();
});

test("symptom: a finished relay answer was lost because the upstream never sent DONE", () => {
  const stream = relay("completions");
  stream.observe(frame({ choices: [{ index: 0, text: "a", finish_reason: "stop" }] }));
  expect(() => stream.assertComplete()).not.toThrow();
  expect(stream.missingEnd().map(({ data }) => data)).toEqual(["[DONE]"]);
});

test("symptom: one unreadable relay frame discarded the whole answer", () => {
  const stream = relay("completions");
  expect(stream.observe(sse("not JSON")).skip).toBe(true);
  expect(stream.observe(frame({ choices: [{ index: 0, text: "a" }], error: {} })).skip).toBe(false);
  expect(() => stream.observe(frame({ error: { message: "overloaded" } }))).toThrow(
    expect.objectContaining({ code: "upstream_stream_error" }),
  );
});

test("symptom: a delivered image was counted as missing because of how it was encoded", () => {
  for (const image of [
    { b64_json: "data:image/png;base64,QUJD" },
    { b64_json: "QUI" },
    { b64_json: "QUJD\nQUJD" },
    { b64_json: "-_-_" },
    { url: "data:image/png;base64,QUJD" },
  ])
    expect(countImageArtifacts([image, { url: "https://cdn.test/2.png" }])).toBe(2);
  expect(countImageArtifacts([{ b64_json: "" }, { url: "not a link" }, {}])).toBe(0);
});

test("a relay that ends before its terminal event cannot complete", () => {
  const stream = relay("completions");
  stream.observe(frame({ choices: [{ index: 0, text: "a" }] }));
  expect(() => stream.assertComplete()).toThrow(
    expect.objectContaining({ code: "stream_interrupted" }),
  );
});

test("a frame matching an error rule fails with the rule's classification and keeps the frame", () => {
  const stream = relay("completions", [
    { path: "vendor_code", equals: "rejected", retry_kind: "client_error" },
  ]);
  const rejected = { vendor_code: "rejected" };
  let thrown: unknown;
  try {
    stream.observe(frame(rejected));
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(UpstreamStreamError);
  expect(thrown).toMatchObject({ status: 400, code: "upstream_stream_error" });
  expect((thrown as UpstreamStreamError).provider.retry_kind).toBe("client_error");
  expect(stream.failedFrame).toEqual(rejected);
});

test("an upstream error object without a matching rule fails as a 502 stream error", () => {
  const stream = relay("completions");
  const failed = { error: { message: "overloaded" } };
  expect(() => stream.observe(frame(failed))).toThrow(
    expect.objectContaining({ status: 502, code: "upstream_stream_error" }),
  );
  expect(stream.failedFrame).toEqual(failed);
});

test.each(["native", "vendor"] as const)(
  "a late %s error cannot drop the valid usage trailer from a finished Completions relay",
  (source) => {
    const stream = relay("completions", [
      { path: "vendor_code", equals: "rejected", retry_kind: "client_error" },
    ]);
    stream.observe(frame({ choices: [{ index: 0, text: "ok", finish_reason: "stop" }] }));
    const error =
      source === "native" ? { error: { message: "too late" } } : { vendor_code: "rejected" };
    expect(stream.observe(frame({ ...error, usage: { completion_tokens: 100 } })).skip).toBe(true);
    expect(
      stream.observe(frame({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 4 } }))
        .skip,
    ).toBe(false);
    stream.observe(done);
    stream.assertComplete();
    expect(stream.failedFrame).toBeUndefined();
    expect(stream.media.usage).toMatchObject({ input_tokens: "9", output_tokens: "4" });
  },
);
