import { describe, expect, test } from "bun:test";
import { decodeRequest, encodeRequest } from "../convert/request.ts";
import { decodeResponse, encodeResponse } from "../convert/response.ts";
import { StreamTranslator } from "../convert/stream.ts";

type Json = ReturnType<typeof JSON.parse>;

const messages = [{ role: "user", content: "hi" }];
const contents = [{ role: "user", parts: [{ text: "hi" }] }];

describe("requests for several candidates", () => {
  test("n and candidateCount convert to each other", () => {
    const gemini: Json = encodeRequest(decodeRequest({ messages, n: 3 }, "chat"), "gemini", "m");
    expect(gemini.generationConfig.candidateCount).toBe(3);
    const chat: Json = encodeRequest(
      decodeRequest({ contents, generationConfig: { candidateCount: 2 } }, "gemini"),
      "chat",
      "m",
    );
    expect(chat.n).toBe(2);
  });

  test.each(["responses", "messages"] as const)(
    "%s cannot return several candidates, so the route is skipped even in compat mode",
    (target) => {
      const convert = (n: number) =>
        encodeRequest(decodeRequest({ messages, n }, "chat", { mode: "compat" }), target, "m", {
          mode: "compat",
          defaultMaxTokens: 16,
        });
      expect(() => convert(2)).toThrow("several candidates");
      expect(() => convert(1)).not.toThrow();
    },
  );

  test("more candidates than Gemini allows are refused", () => {
    const convert = (n: number) =>
      encodeRequest(decodeRequest({ messages, n }, "chat"), "gemini", "m");
    expect(() => convert(9)).toThrow("n > 8");
    expect(() => convert(8)).not.toThrow();
  });
});

const chatAnswer = {
  id: "c1",
  choices: [
    { index: 1, message: { role: "assistant", content: "two" }, finish_reason: "length" },
    {
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "t", type: "function", function: { name: "look", arguments: '{"a":1}' } },
        ],
      },
      finish_reason: "tool_calls",
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 },
};

const geminiAnswer = {
  candidates: [
    { content: { role: "model", parts: [{ text: "one" }] }, finishReason: "STOP" },
    { index: 1, content: { role: "model", parts: [{ text: "two" }] }, finishReason: "MAX_TOKENS" },
  ],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 9, totalTokenCount: 14 },
};

describe("answers with several candidates", () => {
  test("a Chat answer keeps every candidate in index order for Gemini clients", () => {
    const completion = decodeResponse(
      chatAnswer,
      "chat",
      "openai",
      undefined,
      undefined,
      undefined,
      2,
    );
    const body: Json = encodeResponse(completion, "gemini", "m");
    expect(body.candidates).toMatchObject([
      { index: 0, content: { parts: [{ functionCall: { name: "look", args: { a: 1 } } }] } },
      { index: 1, content: { parts: [{ text: "two" }] }, finishReason: "MAX_TOKENS" },
    ]);
    expect(body.usageMetadata).toMatchObject({ candidatesTokenCount: 9 });
  });

  test("a Gemini answer keeps every candidate for Chat clients", () => {
    const completion = decodeResponse(
      geminiAnswer,
      "gemini",
      "gemini",
      undefined,
      undefined,
      undefined,
      2,
    );
    const body: Json = encodeResponse(completion, "chat", "m");
    expect(body.choices).toMatchObject([
      { index: 0, message: { content: "one" }, finish_reason: "stop" },
      { index: 1, message: { content: "two" }, finish_reason: "length" },
    ]);
  });

  test("symptom: an answer was lost because the upstream added a candidate nobody asked for", () => {
    const { parts, alternatives } = decodeResponse(geminiAnswer, "gemini", "gemini");
    expect(parts).toEqual([{ type: "text", text: "one" }]);
    expect(alternatives).toBeUndefined();
  });
});

type Source = "chat" | "gemini";

function translate(source: Source, target: Source, frames: (Json | "[DONE]")[], candidates = 2) {
  const translator = new StreamTranslator(
    source,
    target,
    source === "chat" ? "openai" : "gemini",
    "m",
    { candidates, includeChatUsage: true },
  );
  const chunks = frames.flatMap((frame) => {
    const data = frame === "[DONE]" ? frame : JSON.stringify(frame);
    return translator.consume({ event: "message", id: "", data, wire: `data: ${data}\n\n` }).chunks;
  });
  translator.assertComplete();
  const evidence = translator.settlementEvidence;
  const text = Buffer.concat([...chunks, ...translator.finalize()]).toString();
  const events = text
    .split("\n\n")
    .filter(Boolean)
    .map((line) => line.slice(6));
  const done = events.filter((event) => event === "[DONE]").length;
  const bodies: Json[] = events.filter((event) => event !== "[DONE]").map((e) => JSON.parse(e));
  return { bodies, done, evidence };
}

const delta = (index: number, content: string): Json => ({
  id: "c",
  choices: [{ index, delta: { content }, finish_reason: null }],
});
const finish = (index: number, reason = "stop"): Json => ({
  id: "c",
  choices: [{ index, delta: {}, finish_reason: reason }],
});
const chatUsage = {
  id: "c",
  choices: [],
  usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 },
};
const part = (index: number, text: string, finishReason?: string): Json => ({
  candidates: [{ index, content: { role: "model", parts: [{ text }] }, finishReason }],
});
const usageMetadata = { promptTokenCount: 5, candidatesTokenCount: 9, totalTokenCount: 14 };

const chatText = (bodies: Json[], index: number) =>
  bodies
    .flatMap((body) => body.choices)
    .filter((choice) => choice.index === index)
    .map((choice) => choice.delta.content ?? "")
    .join("");
const geminiText = (bodies: Json[], index: number) =>
  bodies
    .flatMap((body) => body.candidates)
    .filter((candidate) => candidate.index === index)
    .flatMap((candidate) => candidate.content.parts)
    .map((entry) => entry.text)
    .join("");

describe("streams with several candidates", () => {
  test("interleaved Chat choices reach a Gemini client without mixing", () => {
    const { bodies, evidence } = translate("chat", "gemini", [
      delta(0, "a"),
      delta(1, "x"),
      delta(0, "b"),
      finish(0),
      delta(1, "y"),
      finish(1, "length"),
      chatUsage,
      "[DONE]",
    ]);
    expect(geminiText(bodies, 0)).toBe("ab");
    expect(geminiText(bodies, 1)).toBe("xy");
    const finishes = bodies
      .flatMap((body) => body.candidates)
      .filter((candidate) => candidate.finishReason)
      .map((candidate) => [candidate.index, candidate.finishReason]);
    expect(finishes).toEqual([
      [0, "STOP"],
      [1, "MAX_TOKENS"],
    ]);
    expect(bodies.filter((body) => body.usageMetadata)).toHaveLength(1);
    expect(evidence).toMatchObject({ usage: { output_tokens: "9" }, finality: "explicit" });
  });

  test("Gemini candidates in one or several events reach a Chat client with one ending", () => {
    const { bodies, done } = translate("gemini", "chat", [
      { candidates: [part(0, "a").candidates[0], part(1, "x").candidates[0]] },
      part(0, "b", "STOP"),
      { ...part(1, "y", "STOP"), usageMetadata },
    ]);
    expect(chatText(bodies, 0)).toBe("ab");
    expect(chatText(bodies, 1)).toBe("xy");
    expect(done).toBe(1);
    expect(bodies.filter((body) => body.usage)).toMatchObject([
      { choices: [], usage: { completion_tokens: 9 } },
    ]);
  });

  test("tool calls of different candidates stay apart", () => {
    const call = (index: number, name: string): Json => ({
      id: "c",
      choices: [
        {
          index,
          delta: {
            tool_calls: [{ index: 0, id: `t${index}`, function: { name, arguments: "{}" } }],
          },
        },
      ],
    });
    const { bodies } = translate("chat", "gemini", [
      call(0, "first"),
      call(1, "second"),
      finish(0, "tool_calls"),
      finish(1, "tool_calls"),
      chatUsage,
      "[DONE]",
    ]);
    const calls = bodies
      .flatMap((body) => body.candidates)
      .flatMap((candidate) =>
        candidate.content.parts.map((entry: Json) => [candidate.index, entry.functionCall?.name]),
      );
    expect(calls).toEqual([
      [0, "first"],
      [1, "second"],
    ]);
  });

  test.each([
    ["chat", "gemini", [delta(0, "a"), finish(0), chatUsage, "[DONE]"]],
    ["chat", "chat", [delta(0, "a"), finish(0), chatUsage, "[DONE]"]],
    ["gemini", "chat", [{ ...part(0, "a", "STOP"), usageMetadata }]],
    ["gemini", "gemini", [{ ...part(0, "a", "STOP"), usageMetadata }]],
  ] as const)(
    "%s to %s delivers the answer when the upstream returns fewer",
    (source, target, frames) => {
      const { evidence } = translate(source, target, [...frames]);
      expect(evidence).toMatchObject({ usage: { output_tokens: "9" }, finality: "explicit" });
    },
  );

  test("DONE completes a candidate without a finish reason, a cut off stream does not", () => {
    const { bodies } = translate("chat", "gemini", [
      delta(0, "a"),
      finish(0),
      delta(1, "x"),
      "[DONE]",
    ]);
    expect([geminiText(bodies, 0), geminiText(bodies, 1)]).toEqual(["a", "x"]);
    expect(() => translate("gemini", "chat", [part(0, "a", "STOP"), part(1, "x")])).toThrow(
      "incomplete stream",
    );
  });

  test("symptom: an answer was lost because text followed the finish reason", () => {
    const { bodies } = translate("chat", "chat", [finish(0), delta(0, "late"), "[DONE]"]);
    expect(chatText(bodies, 0)).toBe("late");
  });
});

test.each(["chat", "gemini"] as const)(
  "property: sparse %s candidate indices survive unary and streaming conversion without renumbering",
  (source) => {
    const target = source === "chat" ? "gemini" : "chat";
    const kind = source === "chat" ? "openai" : "gemini";
    for (const indices of [[2], [3, 1], [3, 0, 2]]) {
      const content = (index: number) => `answer ${index}`;
      const answer =
        source === "chat"
          ? {
              choices: indices.map((index) => ({
                index,
                message: { content: content(index) },
                finish_reason: "stop",
              })),
            }
          : {
              candidates: indices.map((index) => part(index, content(index), "STOP").candidates[0]),
            };
      const unary: Json = encodeResponse(
        decodeResponse(answer, source, kind, undefined, undefined, undefined, 4),
        target,
        "m",
      );
      const { bodies } = translate(
        source,
        target,
        source === "chat"
          ? [...indices.flatMap((index) => [delta(index, content(index)), finish(index)]), "[DONE]"]
          : [answer],
        4,
      );
      const expected = indices.toSorted().map((index) => [index, content(index)]);
      const actual =
        target === "chat"
          ? unary.choices.map((choice: Json) => [choice.index, choice.message.content])
          : unary.candidates.map((item: Json) => [item.index, item.content.parts[0].text]);
      expect(actual).toEqual(expected);
      for (const index of indices)
        expect((target === "chat" ? chatText : geminiText)(bodies, index)).toBe(content(index));
    }
  },
);

test.each([-1, 0.5, 2])(
  "symptom: an answer was lost because the upstream numbered its candidate %p",
  (index) => {
    for (const source of ["chat", "gemini"] as const) {
      const gemini = source === "gemini";
      const answer = gemini
        ? part(index, "x", "STOP")
        : { choices: [{ index, message: { content: "x" } }] };
      const completion = decodeResponse(
        answer,
        source,
        gemini ? "gemini" : "openai",
        undefined,
        undefined,
        undefined,
        2,
      );
      expect(completion).toMatchObject({ index: 0, parts: [{ type: "text", text: "x" }] });
      const { bodies } = translate(
        source,
        gemini ? "chat" : "gemini",
        gemini ? [answer] : [delta(index, "x"), finish(index), "[DONE]"],
      );
      expect((gemini ? chatText : geminiText)(bodies, 0)).toBe("x");
    }
  },
);

test.each([1, 2, 3])(
  "symptom: an answer was lost because its index equals the candidate count %i",
  (count) => {
    const answer = part(count, "x", "STOP");
    expect(
      decodeResponse(answer, "gemini", "gemini", undefined, undefined, undefined, count),
    ).toMatchObject({ index: 0, parts: [{ type: "text", text: "x" }] });
    expect(chatText(translate("gemini", "chat", [answer], count).bodies, 0)).toBe("x");
  },
);

for (const source of ["chat", "gemini"] as const)
  for (const target of ["chat", "gemini"] as const)
    test.each([0, 1, 7])(
      `a single ${source} candidate starting at %i stays isolated across ${target} frames`,
      (index) => {
        const other = index === 0 ? 1 : 0;
        const frames =
          source === "chat"
            ? [
                delta(index, "first"),
                delta(other, "other"),
                delta(index, "last"),
                finish(index),
                "[DONE]",
              ]
            : [part(index, "first"), part(other, "other"), part(index, "last", "STOP")];
        const { bodies } = translate(source, target, frames, 1);
        expect((target === "chat" ? chatText : geminiText)(bodies, 0)).toBe("firstlast");
      },
    );

for (const source of ["chat", "gemini"] as const) {
  const field = source === "chat" ? "choices" : "candidates";
  const kind = source === "chat" ? "openai" : "gemini";
  const entry = (index: number, text: string, last: boolean) =>
    source === "chat"
      ? { index, delta: { content: text }, finish_reason: last ? "stop" : null }
      : part(index, text, last ? "STOP" : undefined).candidates[0];
  const frames = (items: Json[]) =>
    source === "chat"
      ? [...items, chatUsage, "[DONE]"]
      : [...items.slice(0, -1), { ...items.at(-1), usageMetadata }];

  test.each(["chat", "gemini"] as const)(
    `property: ignored neighbors cannot truncate unindexed ${source} text delivered to %s`,
    (target) => {
      for (const bad of [null, false, [], "bad"]) {
        for (const noisyFrame of [0, 1]) {
          const items = ["星", "🌟"].map((text, i) => {
            const candidate = entry(0, text, i === 1);
            delete candidate.index;
            return { [field]: i === noisyFrame ? [bad, candidate] : [candidate] };
          });
          const { bodies, evidence } = translate(source, target, frames(items), 1);
          const text = bodies.flatMap((body) =>
            target === "chat"
              ? body.choices.map((choice: Json) => choice.delta.content)
              : body.candidates.flatMap((candidate: Json) =>
                  candidate.content.parts.map((piece: Json) => piece.text),
                ),
          );
          expect(text.join("")).toBe("星🌟");
          expect(evidence.usage).toMatchObject({ input_tokens: "5", output_tokens: "9" });
        }
      }
    },
  );

  test(`property: malformed ${source} entries cannot consume the only slot before a valid answer`, () => {
    for (const bad of [null, false, [], "bad"]) {
      for (const index of [0, 1, 7]) {
        const good =
          source === "chat"
            ? { index, message: { role: "assistant", content: "valid" }, finish_reason: "stop" }
            : entry(index, "valid", true);
        const answer = decodeResponse({ [field]: [bad, good] }, source, kind);
        expect(answer.parts).toEqual([{ type: "text", text: "valid" }]);
        for (const target of ["chat", "gemini"] as const) {
          const { bodies, evidence } = translate(
            source,
            target,
            frames([{ [field]: [bad, entry(index, "valid", true)] }]),
            1,
          );
          expect((target === "chat" ? chatText : geminiText)(bodies, 0)).toBe("valid");
          expect(evidence.usage).toMatchObject({ input_tokens: "5", output_tokens: "9" });
        }
      }
    }
  });

  test.each(["chat", "gemini"] as const)(
    `a single ${source} candidate keeps all same-index deltas in a frame delivered to %s`,
    (target) => {
      for (const index of [0, 1, 7]) {
        for (const prefix of ["", "星"]) {
          const { bodies, evidence } = translate(
            source,
            target,
            frames([{ [field]: [entry(index, prefix, false), entry(index, "🌟", true)] }]),
            1,
          );
          expect((target === "chat" ? chatText : geminiText)(bodies, 0)).toBe(prefix + "🌟");
          expect(evidence.usage).toMatchObject({ input_tokens: "5", output_tokens: "9" });
        }
      }
    },
  );

  test.each(["chat", "gemini"] as const)(
    `property: the single ${source} answer delivered to %s keeps its unindexed terminal delta`,
    (target) => {
      for (const index of [0, 1, 7]) {
        for (const omitted of [0, 1]) {
          const pair = [entry(index, "a", false), entry(index, "b", true)];
          delete pair[omitted].index;
          for (const packets of [[{ [field]: pair }], pair.map((item) => ({ [field]: [item] }))]) {
            const { bodies, evidence } = translate(source, target, frames(packets), 1);
            if (packets.length === 1)
              expect((target === "chat" ? chatText : geminiText)(bodies, 0)).toBe("ab");
            const text = bodies.flatMap((body) =>
              target === "chat"
                ? body.choices.map((choice: Json) => choice.delta.content)
                : body.candidates.flatMap((candidate: Json) =>
                    candidate.content.parts.map((piece: Json) => piece.text),
                  ),
            );
            expect(text.join(""), JSON.stringify({ index, omitted, packets })).toBe("ab");
            expect(evidence.usage).toMatchObject({ input_tokens: "5", output_tokens: "9" });
          }
        }
      }
    },
  );

  test.each(["chat", "gemini"] as const)(
    `a single requested ${source} answer excludes extra unindexed choices for %s`,
    (target) => {
      const pair = [entry(0, "first", true), entry(1, "extra", true)];
      for (const item of pair) delete item.index;
      const { bodies } = translate(source, target, frames([{ [field]: pair }]), 1);
      expect(JSON.stringify(bodies)).toContain("first");
      expect(JSON.stringify(bodies)).not.toContain("extra");
    },
  );

  test.each(["chat", "gemini"] as const)(
    `property: omitted indices in ordered ${source} candidates cannot truncate a %s answer`,
    (target) => {
      for (const omitted of [0, 1]) {
        for (const frameIndex of [0, 1]) {
          const items = [
            ["a", "x"],
            ["b", "y"],
          ].map((pair, i) => {
            const candidates = pair.map((value, j) => entry(j, value, i === 1));
            if (i === frameIndex) delete candidates[omitted].index;
            return { [field]: candidates };
          });
          const { bodies } = translate(source, target, frames(items));
          const read = target === "chat" ? chatText : geminiText;
          expect([read(bodies, 0), read(bodies, 1)]).toEqual(["ab", "xy"]);
        }
      }
    },
  );

  test(`property: repeated ${source} indices in a frame keep separate answers across successive frames`, () => {
    for (const target of ["chat", "gemini"] as const) {
      for (const index of [0, 1, 7]) {
        const { bodies } = translate(
          source,
          target,
          frames([
            { [field]: [entry(index, "a", false), entry(index, "x", false)] },
            { [field]: [entry(index, "b", true), entry(index, "y", true)] },
          ]),
        );
        const read = target === "chat" ? chatText : geminiText;
        const first = index === 1 ? 1 : 0;
        expect([read(bodies, first), read(bodies, 1 - first)]).toEqual(["ab", "xy"]);
      }
    }
  });
}

test("property: nonnumeric index objects cannot prevent delivery of a readable choice", () => {
  for (const index of [{ toString: 0 }, { toString: null }, [{ toString: false }]]) {
    const frame = { choices: [{ index, delta: { content: "ok" }, finish_reason: "stop" }] };
    expect(geminiText(translate("chat", "gemini", [frame, "[DONE]"], 1).bodies, 0)).toBe("ok");
  }
});
