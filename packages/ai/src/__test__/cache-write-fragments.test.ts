import { expect, test } from "bun:test";
import { emptyOverrides, frame, sse } from "../../../../tests/support/provider-stream.ts";
import {
  compileProviderBinding,
  createProviderStream,
  createProviderUnaryBody,
  extractUsage,
  prepareUpstreamRequest,
} from "../index.ts";

const partition = {
  hit_field: "prompt_tokens_details.cached_tokens",
  writes: {
    total_fields: ["prompt_tokens_details.cache_creation_input_tokens"],
    ttl_5m_field: "prompt_tokens_details.cache_creation.ephemeral_5m_input_tokens",
    ttl_1h_field: "prompt_tokens_details.cache_creation.ephemeral_1h_input_tokens",
  },
};

const prompt = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
const answer = { index: 0, finish_reason: "stop" };

function openChat() {
  const stream = createProviderStream({
    source: "chat",
    target: "chat",
    usageDialect: "openai",
    model: "m",
    overrides: { ...emptyOverrides, usage_cache_partition: partition },
    upstreamStatus: 200,
    includeChatUsage: true,
  });
  stream.consume(frame({ choices: [{ ...answer, delta: { content: "yes" } }] }), true);
  return stream;
}

test("a single included write duration must not inflate prompt, output or total in a converted response", async () => {
  const binding = compileProviderBinding(
    {
      name: "fixture",
      version: "1",
      config: {
        base_dialect: "openai_chat",
        usage_dialect: "openai",
        auth: { scheme: "none" },
        endpoints: { default: { path: "/v1/chat/completions" } },
        usage_cache_partition: partition,
      },
    },
    {
      baseUrl: "https://upstream.example.test",
      upstreamModel: "m",
      channelAdapterConfig: undefined,
      routeAdapterOverrides: undefined,
      requestPolicy: undefined,
    },
  );
  const clientBody = { model: "m", input: "hi" };
  const prepared = await prepareUpstreamRequest({
    binding,
    signer: { staticHeader: () => null, sign: async () => {} },
    operation: "responses",
    clientBody,
    isStream: false,
    signal: new AbortController().signal,
  });
  for (const ttl of ["5m", "1h"]) {
    for (const total of [undefined, 30]) {
      const unary = createProviderUnaryBody(
        prepared,
        {
          choices: [{ ...answer, message: { role: "assistant", content: "answer" } }],
          usage: {
            ...prompt,
            prompt_tokens_details: {
              cached_tokens: 20,
              cache_creation_input_tokens: total,
              cache_creation: { [`ephemeral_${ttl}_input_tokens`]: 30 },
            },
          },
        },
        clientBody,
      );
      const usage = unary.readUsage("responses");
      expect(usage).toMatchObject({
        input_tokens: "50",
        cached_input_tokens: "20",
        [`cache_write_${ttl}_tokens`]: "30",
        output_tokens: "10",
      });
      expect(unary.usageConflict?.code).toBe(
        total === undefined ? "usage_alias_conflict" : undefined,
      );
      const { body } = unary.render("responses", "m", usage);
      expect(body.usage).toMatchObject({
        input_tokens: 100,
        output_tokens: 10,
        total_tokens: 110,
        input_tokens_details: { cached_tokens: 20, cache_write_tokens: 30 },
      });
      expect(body.output).toMatchObject([{ content: [{ text: "answer" }] }]);
    }
  }
});

test.each(["5m", "1h"] as const)(
  "property: included %s writes are disjoint from ordinary input even before the aggregate arrives",
  (ttl) => {
    for (const quantity of [0, 30, 40]) {
      const detail = { cache_creation: { [`ephemeral_${ttl}_input_tokens`]: quantity } };
      const total = { cache_creation_input_tokens: 40 };
      for (const packets of [[detail], [detail, total], [total, detail]]) {
        const stream = openChat();
        stream.consume(
          frame({
            choices: [],
            usage: { ...prompt, prompt_tokens_details: { cached_tokens: 20 } },
          }),
          true,
        );
        const label = JSON.stringify(packets);
        for (const part of packets) {
          for (let replay = 0; replay < 2; replay++) {
            stream.consume(frame({ choices: [], usage: { prompt_tokens_details: part } }), true);
            const usage = stream.billingEvidence().usage!;
            const writes = usage.cache_write_tokens ?? usage[`cache_write_${ttl}_tokens` as const];
            expect(
              Number(usage.input_tokens) + Number(usage.cached_input_tokens) + Number(writes),
              label,
            ).toBe(100);
            expect(stream.usageConflict, label).toBeUndefined();
          }
        }
        stream.consume(sse("[DONE]"), false);
        stream.assertComplete();
        const evidence = stream.billingEvidence();
        const incomplete = packets.length === 1;
        expect(evidence.usage, label).toMatchObject({
          input_tokens: String(incomplete ? 80 - quantity : 40),
          cached_input_tokens: "20",
          [`cache_write_${ttl}_tokens`]: String(quantity),
          output_tokens: "10",
        });
        expect(evidence.usage?.cache_write_tokens, label).toBe(incomplete ? undefined : "40");
        expect(stream.usageConflict?.code, label).toBe(
          incomplete ? "usage_alias_conflict" : undefined,
        );
      }
    }
  },
);

test.each(["5m", "1h"])(
  "property: a %s write duration exceeding its prompt or total cannot be billed separately on recovery",
  (ttl) => {
    const base = { ...prompt, prompt_tokens_details: { cached_tokens: 20 } };
    const total = { prompt_tokens_details: { cache_creation_input_tokens: 40 } };
    for (const quantity of [41, 81]) {
      const detail = {
        prompt_tokens_details: { cache_creation: { [`ephemeral_${ttl}_input_tokens`]: quantity } },
      };
      const packets = [
        [base, total, detail],
        [base, detail, total],
        [detail, base, total],
      ];
      if (quantity === 81) packets.push([base, detail], [detail, base]);
      for (const parts of packets) {
        const stream = openChat();
        for (const usage of parts) stream.consume(frame({ choices: [], usage }), true);
        stream.consume(sse("[DONE]"), false);
        stream.assertComplete();
        const label = JSON.stringify(parts);
        const { usage } = stream.billingEvidence();
        expect(usage, label).toEqual({
          input_tokens: parts.includes(total) ? "40" : "80",
          cached_input_tokens: "20",
          output_tokens: "10",
          ...(parts.includes(total) && { cache_write_tokens: "40" }),
        });
        expect(stream.usageConflict?.code, label).toBe("usage_alias_conflict");
      }
    }
  },
);

test.each(["5m", "1h"])(
  "property: splitting or replaying the Messages %s duration cannot erase a compatible write total",
  (ttl) => {
    for (const quantity of [0, 30, 40]) {
      const detail = { cache_creation: { [`ephemeral_${ttl}_input_tokens`]: quantity } };
      const total = { cache_creation_input_tokens: 40 };
      for (const packets of [
        [detail, total],
        [total, detail],
        [detail, total, detail],
        [total, detail, total],
      ]) {
        for (const damaged of [false, true]) {
          const stream = createProviderStream({
            source: "messages",
            target: "chat",
            usageDialect: "anthropic",
            model: "m",
            overrides: emptyOverrides,
            upstreamStatus: 200,
            includeChatUsage: true,
          });
          const chunks: Uint8Array[] = [];
          const send = (type: string, data: object = {}) => {
            const result = stream.consume(frame({ type, ...data }, type), true);
            chunks.push(...result.chunks);
          };
          send("message_start", {
            message: {
              id: "msg",
              role: "assistant",
              content: [],
              usage: { input_tokens: 50, cache_read_input_tokens: 10, ...packets[0] },
            },
          });
          send("content_block_start", {
            index: 0,
            content_block: { type: "text", text: "answer" },
          });
          send("content_block_stop", { index: 0 });
          for (const extra of packets.slice(1, -1))
            send("message_delta", { delta: {}, usage: extra });
          send("message_delta", {
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 3, ...packets.at(-1), ...(damaged && { audio_seconds: -1 }) },
          });
          send("message_stop");
          stream.assertComplete();
          const evidence = stream.billingEvidence();
          const label = JSON.stringify({ packets, damaged });
          expect(evidence.usage, label).toEqual({
            input_tokens: "50",
            cached_input_tokens: "10",
            cache_write_tokens: "40",
            [`cache_write_${ttl}_tokens`]: String(quantity),
            output_tokens: "3",
          });
          expect(Boolean(stream.usageConflict), label).toBe(damaged);
          const events = Buffer.concat([...chunks, ...stream.finalize(() => evidence.usage)])
            .toString()
            .split("\n")
            .filter((line) => line.startsWith("data: {"))
            .map((line) => JSON.parse(line.slice(6)));
          expect(
            events
              .flatMap((event) => event.choices)
              .map((choice) => choice.delta.content)
              .join(""),
            label,
          ).toBe("answer");
          expect(
            events.filter((event) => event.usage),
            label,
          ).toMatchObject([
            {
              usage: {
                prompt_tokens: 100,
                total_tokens: 103,
                prompt_tokens_details: { cache_write_tokens: 40 },
              },
            },
          ]);
        }
      }
    }
  },
);

test("property: separately reported Messages durations recover all writes in any order until a new total replaces them", () => {
  const total = { cache_creation_input_tokens: 200_000_001 };
  const short = { cache_creation: { ephemeral_5m_input_tokens: 190_000_000 } };
  const hourly = { cache_creation: { ephemeral_1h_input_tokens: 10_000_001 } };
  for (const [a, b] of [
    [short, hourly],
    [hourly, short],
  ] as const) {
    for (const packets of [
      [a, b],
      [total, a, b],
      [a, total, b],
      [a, b, total],
    ]) {
      let observed;
      for (const usage of packets) observed = extractUsage({ usage }, "anthropic", observed);
      expect(observed, JSON.stringify(packets)).toEqual({
        cache_write_tokens: "200000001",
        cache_write_5m_tokens: "190000000",
        cache_write_1h_tokens: "10000001",
      });
      expect(
        extractUsage(
          { usage: { cache_creation_input_tokens: 200_000_002 } },
          "anthropic",
          observed,
        ),
      ).toEqual({
        cache_write_tokens: "200000002",
      });
    }
  }
});
