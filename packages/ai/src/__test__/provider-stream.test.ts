import { expect, test } from "bun:test";
import type { Protocol, UsageDialect } from "../values/vocabulary.ts";
import { mergeAdapterOverrides } from "../provider/declarative.ts";
import { getProviderStreamFraming } from "../provider/stream-framing.ts";
import { SSEParser } from "../protocol/wire/sse.ts";
import {
  createProviderStream,
  type DeclarativeProviderConfig,
  type SSEEvent,
  UpstreamStreamError,
} from "../index.ts";

const passthrough: DeclarativeProviderConfig = {
  base_dialect: "passthrough",
  usage_dialect: "openai",
  auth: { scheme: "none" },
  endpoints: { default: { path: "/v1/chat/completions" } },
};

function open(
  protocol: Protocol,
  options: {
    target?: Protocol;
    usageDialect?: UsageDialect;
    overrides?: Parameters<typeof mergeAdapterOverrides>[1];
  } = {},
) {
  return createProviderStream({
    source: protocol,
    target: options.target ?? protocol,
    usageDialect: options.usageDialect ?? "openai",
    model: "public-model",
    overrides: mergeAdapterOverrides(passthrough, options.overrides ?? {}),
    upstreamStatus: 200,
    includeChatUsage: false,
  });
}

const sse = (data: string): SSEEvent => ({
  event: "message",
  data,
  id: "",
  wire: `data: ${data}\n\n`,
});

test("property: included cache writes may arrive separately from the prompt total without losing the TTL", () => {
  const totals = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
  for (const placement of ["before", "with", "after"]) {
    const stream = open("chat", {
      overrides: {
        usage_cache_partition: {
          hit_field: "details.read",
          writes: { total_fields: ["details.write"], ttl_5m_field: "details.short" },
        },
        usage_aliases: [{ source_path: "usage.details.write", target: "cache_write_tokens" }],
      },
    });
    const send = (body: object) => stream.consume(sse(JSON.stringify(body)), true);
    send({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] });
    const details = { read: 20, write: 30, short: 30 };
    if (placement === "before") send({ choices: [], usage: { details } });
    send({
      choices: [],
      usage: { ...totals, details: placement === "with" ? details : { read: 20 } },
    });
    if (placement === "after") send({ choices: [], usage: { details } });
    send({ choices: [], usage: { completion_tokens: 10 } });
    send({ choices: [], usage: null });
    expect(stream.billingEvidence().usage, placement).toEqual({
      input_tokens: "50",
      cached_input_tokens: "20",
      cache_write_tokens: "30",
      cache_write_5m_tokens: "30",
      output_tokens: "10",
    });
  }
});

test("property: separately reported modality counts cannot exceed the reconciled usage totals", () => {
  for (const dialect of ["openai", "gemini"] as const) {
    for (const late of [false, true]) {
      for (const audio of [15, 21]) {
        const stream = open(dialect === "openai" ? "chat" : "gemini", { usageDialect: dialect });
        const send = (body: object) => stream.consume(sse(JSON.stringify(body)), true);
        const fields = (metadata: object) =>
          dialect === "openai" ? { choices: [], usage: metadata } : { usageMetadata: metadata };
        if (dialect === "openai")
          send({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] });
        else
          send({
            candidates: [
              { index: 0, content: { parts: [{ text: "done" }] }, finishReason: "STOP" },
            ],
          });
        const totals =
          dialect === "openai"
            ? { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 }
            : { promptTokenCount: 20, candidatesTokenCount: 8, totalTokenCount: 28 };
        const details =
          dialect === "openai"
            ? { prompt_tokens_details: { audio_tokens: audio } }
            : { promptTokensDetails: [{ modality: "AUDIO", tokenCount: audio }] };
        function meter() {
          send(fields(late ? totals : details));
          send(fields(late ? details : totals));
          if (dialect === "openai") stream.consume(sse("[DONE]"), false);
          stream.assertComplete();
          return stream.billingEvidence();
        }
        const { usage } = meter();
        if (audio > 20) {
          expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
          expect(usage).toMatchObject({ input_tokens: "20", output_tokens: "8" });
        } else {
          expect(stream.usageConflict).toBeUndefined();
          expect(usage?.audio_input_tokens).toBe(String(audio));
        }
      }
    }
  }
});

test("property: separate aggregate and TTL cache reports settle in either order, while an incomplete final partition rejects", () => {
  for (const details of [
    [{ short: 30 }, { write: 30 }],
    [{ write: 30 }, { short: 30 }],
    [{ short: 30 }],
  ]) {
    const stream = open("chat", {
      overrides: {
        usage_cache_partition: {
          hit_field: "details.read",
          writes: { total_fields: ["details.write"], ttl_5m_field: "details.short" },
        },
      },
    });
    const send = (body: object) => stream.consume(sse(JSON.stringify(body)), true);
    send({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] });
    send({
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        details: { read: 20 },
      },
    });
    for (const snapshot of details) send({ choices: [], usage: { details: snapshot } });
    stream.consume(sse("[DONE]"), false);
    const { usage } = stream.billingEvidence();
    if (details.length === 1) {
      expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
      expect(usage?.output_tokens).toBe("10");
    } else
      expect(usage).toEqual({
        input_tokens: "50",
        cached_input_tokens: "20",
        cache_write_tokens: "30",
        cache_write_5m_tokens: "30",
        output_tokens: "10",
      });
  }
});

test("property: independently reported Gemini modality partitions are validated as a whole", () => {
  for (const totalFirst of [true, false]) {
    const stream = open("gemini", { usageDialect: "gemini" });
    const totals = { promptTokenCount: 20, candidatesTokenCount: 8, totalTokenCount: 28 };
    const details = {
      promptTokensDetails: [
        { modality: "TEXT", tokenCount: 19 },
        { modality: "AUDIO", tokenCount: 2 },
      ],
    };
    stream.consume(
      sse(
        JSON.stringify({
          candidates: [{ index: 0, content: { parts: [{ text: "done" }] }, finishReason: "STOP" }],
        }),
      ),
      true,
    );
    for (const usageMetadata of totalFirst ? [totals, details] : [details, totals])
      stream.consume(sse(JSON.stringify({ usageMetadata })), true);
    stream.assertComplete();
    const { usage } = stream.billingEvidence();
    expect(stream.usageConflict?.code).toBe("usage_alias_conflict");
    expect(usage).toMatchObject({ input_tokens: "20", output_tokens: "8" });
  }
});

test("property: later terminal samples cannot lower billable cache or modality counters", () => {
  for (const metering of ["write", "5m", "audio", "gemini"] as const) {
    for (const next of [30, 10]) {
      const gemini = metering === "gemini";
      const stream = open(gemini ? "gemini" : "chat", {
        usageDialect: gemini ? "gemini" : "openai",
        overrides: {
          usage_cache_partition: {
            hit_field: "cache.hit",
            writes: { total_fields: ["cache.write"], ttl_5m_field: "cache.short" },
          },
        },
      });
      const send = (body: object) => stream.consume(sse(JSON.stringify(body)), true);
      if (gemini)
        send({
          candidates: [{ index: 0, content: { parts: [{ text: "done" }] }, finishReason: "STOP" }],
        });
      else send({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] });
      const record = (value: number) =>
        gemini
          ? {
              usageMetadata: {
                promptTokenCount: 100,
                candidatesTokenCount: 8,
                totalTokenCount: 108,
                promptTokensDetails: [{ modality: "AUDIO", tokenCount: value }],
              },
            }
          : {
              choices: [],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 8,
                total_tokens: 108,
                ...(metering === "audio"
                  ? { prompt_tokens_details: { audio_tokens: value } }
                  : {
                      cache: {
                        hit: 20,
                        write: metering === "write" ? value : 30,
                        ...(metering === "5m" ? { short: value } : {}),
                      },
                    }),
              },
            };
      send(record(30));
      function finish() {
        send(record(next));
        if (!gemini) stream.consume(sse("[DONE]"), false);
        stream.assertComplete();
        return stream.billingEvidence().usage;
      }
      expect(finish()?.output_tokens, metering).toBe("8");
      expect(stream.usageConflict?.code, metering).toBe(
        next < 30 ? "usage_alias_conflict" : undefined,
      );
    }
  }
});
const frame = (body: Record<string, unknown>) => sse(JSON.stringify(body));
const text = (chunks: Uint8Array[]) =>
  chunks.map((chunk) => new TextDecoder().decode(chunk)).join("");
const content = (value: string) => ({ choices: [{ index: 0, delta: { content: value } }] });
const finish = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };

test("symptom: a passthrough Chat stream was refused because its only choice had the wrong index", () => {
  const stream = open("chat");
  const { chunks } = stream.consume(
    frame({ choices: [{ index: 1, delta: { content: "x" } }] }),
    false,
  );
  expect(text(chunks)).toContain('"choices":[{"index":0,"delta":{"content":"x"}}]');
  expect([...stream.adaptations]).toEqual(["candidate_index"]);
});

test("a passthrough stream presents the public model name instead of the upstream one", () => {
  const stream = open("chat");
  const output = text(
    stream.consume(frame({ model: "vendor-internal", ...content("hi") }), false).chunks,
  );
  expect(output).toContain('"model":"public-model"');
  expect(output).not.toContain("vendor-internal");
});

test("a passthrough Messages stream that ends before any content is not completed by DONE", () => {
  const stream = open("messages");
  stream.consume(frame({ type: "message_start", message: { usage: { input_tokens: 1 } } }), false);
  expect(stream.consume(sse("[DONE]"), false).chunks).toEqual([]);
  expect(() => stream.assertComplete()).toThrow(
    expect.objectContaining({ status: 502, code: "stream_truncated" }),
  );
});

test("symptom: a passthrough Messages answer was lost when DONE replaced its closing events", () => {
  const stream = open("messages");
  for (const body of [
    { type: "message_start", message: { usage: { input_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
  ])
    stream.consume(frame(body), false);
  stream.consume(sse("[DONE]"), false);
  stream.assertComplete();
  const types = text(stream.finalize()).match(/"type":"(content|message)_[a-z_]+"/g);
  expect(types).toEqual([
    '"type":"content_block_stop"',
    '"type":"message_delta"',
    '"type":"message_stop"',
  ]);
});

test("a frame matching an error rule fails with the rule's classification and keeps the frame", () => {
  const stream = open("chat", {
    overrides: {
      error_rules: [{ path: "vendor_code", equals: "rejected", retry_kind: "client_error" }],
    },
  });
  const rejected = { vendor_code: "rejected" };
  let thrown: unknown;
  try {
    stream.consume(frame(rejected), false);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(UpstreamStreamError);
  expect(thrown).toMatchObject({ status: 400, code: "upstream_stream_error" });
  expect((thrown as UpstreamStreamError).provider.retry_kind).toBe("client_error");
  expect(stream.failedFrame).toEqual(rejected);
});

test("symptom: raw Gemini terminal usage drops a previously reported billable alias", () => {
  for (const pages of [1, 7]) {
    for (const finalAlias of [false, true]) {
      const stream = open("gemini", {
        usageDialect: "gemini",
        overrides: { usage_aliases: [{ target: "pages", source_path: "meter.pages" }] },
      });
      stream.consume(
        frame({
          usageMetadata: { promptTokenCount: 11, toolUsePromptTokenCount: 2 },
          ...(finalAlias ? {} : { meter: { pages } }),
        }),
        false,
      );
      stream.consume(
        frame({
          candidates: [{ finishReason: "STOP" }],
          usageMetadata: { candidatesTokenCount: 3 },
          ...(finalAlias ? { meter: { pages } } : {}),
        }),
        false,
      );
      expect(stream.billingEvidence().usage, `pages ${pages} final ${finalAlias}`).toEqual({
        input_tokens: "13",
        output_tokens: "3",
        pages: String(pages),
      });
    }
  }
});

test.each([
  [
    "chat",
    finish,
    { choices: [] },
    { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
  ],
  [
    "messages",
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
    { type: "message_delta", delta: {}, usage: { output_tokens: 2 } },
    { type: "message_delta", delta: { stop_reason: "max_tokens" } },
  ],
  [
    "gemini",
    { candidates: [{ finishReason: "STOP" }] },
    { usageMetadata: { candidatesTokenCount: 2 } },
    { candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: { candidatesTokenCount: 2 } },
  ],
] as const)(
  "symptom: a finished %s answer was lost because the upstream repeated its finish reason differently",
  (protocol, initial, usageTrailer, conflictingFinish) => {
    for (const mode of ["passthrough", "converted"] as const) {
      const target = mode === "converted" ? (protocol === "chat" ? "responses" : "chat") : protocol;
      const stream = open(protocol, {
        target,
        ...(protocol === "gemini" && { usageDialect: "gemini" }),
      });
      const consume = (body: Record<string, unknown>) => stream.consume(frame(body), false);
      consume(initial);
      expect(() => consume(usageTrailer), mode).not.toThrow();
      const repeat = protocol === "gemini" ? { ...initial, ...usageTrailer } : initial;
      expect(() => consume(repeat), mode).not.toThrow();
      expect(() => consume(conflictingFinish), mode).not.toThrow();
      expect(() => stream.assertComplete(), mode).not.toThrow();
    }
  },
);

test("a Chat frame carries routing content only when a choice adds text or a tool call", () => {
  const cases: [Record<string, unknown>, boolean][] = [
    [content("hi"), true],
    [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1" }] } }] }, true],
    [{ choices: [{ index: 0, delta: { role: "assistant" } }] }, false],
    [{ choices: [], usage: { prompt_tokens: 1, completion_tokens: 0 } }, false],
  ];
  for (const [body, expected] of cases)
    expect(
      open("chat").consume(frame(body), true).hasSourceContent === true,
      JSON.stringify(body),
    ).toBe(expected);
});

test("symptom: upstream SSE comments and data-less events were forwarded verbatim in same-protocol mode", () => {
  const stream = open("chat");
  const comment: SSEEvent = { event: "message", data: "", id: "", wire: ": secret\n\n" };
  const named: SSEEvent = {
    event: "secret",
    data: "",
    id: "secret",
    wire: "event: secret\nid: secret\n\n",
  };
  expect(stream.consume(comment, false).chunks).toEqual([]);
  expect(stream.consume(named, false).chunks).toEqual([]);
  expect(text(stream.consume(frame(content("fine")), false).chunks)).toContain('"content":"fine"');
});

test.each(["chat", "messages", "responses", "gemini"] as const)(
  "property: a named empty %s stream error was discarded with benign empty events",
  (protocol) => {
    for (const dataLine of ["", "data:\n"]) {
      const stream = open(protocol);
      const events = new SSEParser().feed(
        Buffer.from(`event: ping\n\nevent: error\n${dataLine}\n`),
        true,
      );
      expect(events.map(({ event }) => event)).toEqual(["ping", "error"]);
      const [ping, error] = events;
      expect(stream.consume(ping!, false).chunks).toEqual([]);
      expect(() => stream.consume(error!, false)).toThrow(
        expect.objectContaining({ status: 502, code: "provider_stream_error" }),
      );
      expect(stream.failed).toBe(true);
    }
  },
);

test("property: Chat cache tails without an initial hit count must admit a cumulative partition", () => {
  const snapshots = [];
  for (let prompt = 0; prompt <= 5; prompt++) {
    for (let write = 0; write <= prompt; write++) {
      const witnesses = [];
      for (let hit = 0; hit <= prompt; hit++)
        for (let input = 0; input <= prompt; input++)
          if (hit + input + write === prompt) witnesses.push({ hit, input });
      snapshots.push({ prompt, write, witnesses });
    }
  }
  for (const first of snapshots) {
    for (const last of snapshots) {
      for (const hit of [undefined, ...last.witnesses.map((part) => part.hit)]) {
        const possible =
          first.write <= last.write &&
          first.witnesses.some((a) =>
            last.witnesses.some(
              (b) => (hit === undefined || b.hit === hit) && a.hit <= b.hit && a.input <= b.input,
            ),
          );
        const stream = open("chat");
        const report = ({ prompt, write }: typeof first, cached_tokens?: number) =>
          stream.consume(
            sse(
              JSON.stringify({
                choices: [],
                usage: {
                  prompt_tokens: prompt,
                  completion_tokens: 2,
                  total_tokens: prompt + 2,
                  prompt_tokens_details: { cache_write_tokens: write, cached_tokens },
                },
              }),
            ),
            false,
          );
        stream.consume(
          sse(
            JSON.stringify({
              choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
            }),
          ),
          true,
        );
        report(first);
        const observe = () => {
          report(last, hit);
          stream.consume(sse("[DONE]"), false);
          stream.assertComplete();
          return stream.billingEvidence().usage;
        };
        const label = JSON.stringify({ first, last, hit });
        const usage = observe();
        expect(stream.usageConflict?.code, label).toBe(
          possible ? undefined : "usage_alias_conflict",
        );
        if (!possible) expect(usage?.output_tokens, label).toBe("2");
        else
          expect(usage, label).toMatchObject({
            input_tokens: String(last.witnesses.find((value) => value.hit === (hit ?? 0))!.input),
            output_tokens: "2",
            cache_write_tokens: String(last.write),
            ...(hit === undefined ? {} : { cached_input_tokens: String(hit) }),
          });
      }
    }
  }
});

test.each([65536, 262143, 4 * 1024 * 1024])(
  "property: a Gemini image over 1 MiB survives transport chunks of %i bytes",
  (step) => {
    const data = "A".repeat(3 * 1024 * 1024);
    const body = JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data } }] } }],
    });
    const wire = new TextEncoder().encode(`data: ${body}\n\n`);
    const parser = getProviderStreamFraming("sse").createDecoder();
    const events = [];
    for (let start = 0; start < wire.length; start += step)
      events.push(...parser.feed(wire.subarray(start, start + step)));
    expect(events.map((event) => event.data)).toEqual([body]);
  },
);

test("symptom: same-protocol unknown vendor extension stream events are not recognized as target output", () => {
  const chatStream = open("chat");
  expect(
    chatStream.consume(
      frame({ choices: [{ index: 0, delta: { role: "assistant", obfuscation: "pad" } }] }),
      false,
    ).hasTargetContent,
  ).toBe(false);
  expect(chatStream.hasTargetOutput).toBe(false);
  expect(
    chatStream.consume(
      frame({ choices: [{ index: 0, delta: { vendor_widget: { ok: true } } }] }),
      false,
    ).hasTargetContent,
  ).toBe(true);
  expect(chatStream.hasTargetOutput).toBe(true);
  chatStream.consume(sse("[DONE]"), false);
  expect(() => chatStream.assertComplete()).not.toThrow();

  const messagesStream = open("messages", { usageDialect: "anthropic" });
  expect(
    messagesStream.consume(frame({ type: "message_start", message: { id: "m1" } }), false)
      .hasTargetContent,
  ).toBe(false);
  expect(
    messagesStream.consume(
      frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      false,
    ).hasTargetContent,
  ).toBe(false);
  expect(messagesStream.hasTargetOutput).toBe(false);
  expect(
    messagesStream.consume(
      frame({
        type: "content_block_delta",
        index: 0,
        delta: { type: "vendor_patch_delta", patch: "+1" },
      }),
      false,
    ).hasTargetContent,
  ).toBe(true);
  expect(messagesStream.hasTargetOutput).toBe(true);

  const responsesStream = open("responses");
  expect(
    responsesStream.consume(
      frame({
        type: "response.created",
        response: { id: "r1", status: "in_progress", output: [] },
      }),
      false,
    ).hasTargetContent,
  ).toBe(false);
  expect(responsesStream.hasTargetOutput).toBe(false);
  expect(
    responsesStream.consume(frame({ type: "response.vendor_item.delta", delta: "chunk" }), false)
      .hasTargetContent,
  ).toBe(true);
  expect(responsesStream.hasTargetOutput).toBe(true);

  const responsesItemStream = open("responses");
  expect(
    responsesItemStream.consume(
      frame({
        type: "response.output_item.done",
        item: { id: "vi_1", type: "vendor_card", status: "completed", data: { a: 1 } },
      }),
      false,
    ).hasTargetContent,
  ).toBe(true);
  expect(responsesItemStream.hasTargetOutput).toBe(true);

  const geminiStream = open("gemini", { usageDialect: "gemini" });
  expect(
    geminiStream.consume(
      frame({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "" }] } }] }),
      false,
    ).hasTargetContent,
  ).toBe(false);
  expect(geminiStream.hasTargetOutput).toBe(false);
  expect(
    geminiStream.consume(
      frame({
        candidates: [
          { index: 0, content: { role: "model", parts: [{ vendorWidget: { ok: true } }] } },
        ],
      }),
      false,
    ).hasTargetContent,
  ).toBe(true);
  expect(geminiStream.hasTargetOutput).toBe(true);
});

test.each(["gemini", "chat"] as const)(
  "Gemini usage after the finish marker counts only before an explicit sentinel for %s",
  (target) => {
    for (const trailing of [false, true]) {
      const stream = open("gemini", { target, usageDialect: "gemini" });
      stream.consume(
        frame({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }),
        true,
      );
      stream.consume(
        frame({
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        }),
        false,
      );
      stream.consume(sse("[DONE]"), false);
      if (trailing)
        stream.consume(
          frame({
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 50,
              totalTokenCount: 150,
            },
          }),
          false,
        );
      stream.assertComplete();
      expect(stream.billingEvidence()).toMatchObject({
        finalOutputUsage: true,
        usage: { input_tokens: "10", output_tokens: "5" },
        outputTokenFloor: "5",
      });
    }
  },
);

test.each(["vendor", "native"] as const)(
  "late %s errors cannot change metering aliases after the stop reason",
  (kind) => {
    const stream = open("chat", {
      overrides: {
        error_rules: [{ path: "vendor_code", equals: "rejected", retry_kind: "client_error" }],
        usage_aliases: [{ target: "pages", source_path: "meter.pages" }],
      },
    });
    stream.consume(
      frame({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }),
      true,
    );
    stream.consume(frame({ choices: [], meter: { pages: 2 } }), false);
    const error =
      kind === "vendor" ? { vendor_code: "rejected" } : { error: { message: "failed" } };
    stream.consume(frame({ choices: [], ...error, meter: { pages: 9 } }), false);
    stream.consume(
      frame({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 4 } }),
      false,
    );
    stream.consume(sse("[DONE]"), false);
    stream.assertComplete();
    expect(stream.billingEvidence().usage).toMatchObject({
      pages: "2",
      input_tokens: "9",
      output_tokens: "4",
    });
  },
);
