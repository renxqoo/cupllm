import { expect, test } from "bun:test";
import { emptyOverrides, frame } from "../../../../../tests/support/provider-stream.ts";
import { createProviderStream } from "../../index.ts";
import { SSEParser } from "../wire/sse.ts";

function open(target: "gemini" | "chat" | "messages" = "gemini") {
  const stream = createProviderStream({
    source: "responses",
    target,
    usageDialect: "openai",
    model: "m",
    overrides: emptyOverrides,
    upstreamStatus: 200,
    includeChatUsage: false,
  });
  const parser = new SSEParser();
  function parse(chunks: Uint8Array[]) {
    return parser
      .feed(Buffer.concat(chunks))
      .filter((event) => event.data !== "[DONE]")
      .map((event) => JSON.parse(event.data));
  }
  function send(body: Record<string, unknown>) {
    return parse(stream.consume(frame(body), true).chunks);
  }
  return {
    send,
    finish(output: object[]) {
      return [
        ...send({ type: "response.completed", response: { status: "completed", output } }),
        ...parse(stream.finalize()),
      ];
    },
    observed: stream.observedOutput,
  };
}

const a = {
  type: "function_call",
  id: "fc_a",
  call_id: "call_a",
  name: "first",
  arguments: '{"n":1}',
};
const b = {
  type: "function_call",
  id: "fc_b",
  call_id: "call_b",
  name: "second",
  arguments: '{"n":2}',
};
const added = (item: object, output_index?: number) => ({
  type: "response.output_item.added",
  output_index,
  item: { ...item, arguments: "" },
});
const done = (item: object, output_index?: number) => ({
  type: "response.output_item.done",
  output_index,
  item,
});
function calls(events: ReturnType<typeof JSON.parse>[]) {
  return events
    .flatMap((event) => event.candidates[0].content.parts)
    .map((part) => part.functionCall);
}

test("property: colliding Responses tool indices route interleaved arguments by item ID and release the ready prefix at each done", () => {
  for (const index of [undefined, 0, 1_000_000_000, Number.MAX_SAFE_INTEGER]) {
    for (const ids of [true, false]) {
      const first = { ...a, call_id: ids ? a.call_id : undefined };
      const second = { ...b, call_id: ids ? b.call_id : undefined };
      for (const reverse of [false, true]) {
        for (let cut = 1; cut < a.arguments.length; cut++) {
          const label = JSON.stringify({ index, ids, reverse, cut });
          const s = open();
          const sent = [...s.send(added(first, index)), ...s.send(added(second, index))];
          for (const [item, delta] of [
            [first, a.arguments.slice(0, cut)],
            [second, b.arguments.slice(0, cut)],
            [second, b.arguments.slice(cut)],
            [first, a.arguments.slice(cut)],
          ] as const) {
            sent.push(
              ...s.send({
                type: "response.function_call_arguments.delta",
                item_id: item.id,
                output_index: index,
                delta,
              }),
            );
          }
          expect(calls(sent), label).toEqual([]);
          sent.push(...s.send(done(reverse ? second : first, index)));
          expect(
            calls(sent).map((call) => call.name),
            label,
          ).toEqual(reverse ? [] : ["first"]);
          sent.push(...s.send(done(reverse ? first : second, index)));
          const ready = calls(sent);
          expect(ready, label).toMatchObject([
            { name: "first", args: { n: 1 } },
            { name: "second", args: { n: 2 } },
          ]);
          expect(
            ready.map((call) => call.id),
            label,
          ).toEqual(
            ids ? ["call_a", "call_b"] : [expect.stringMatching(/.+/), expect.stringMatching(/.+/)],
          );
          expect(ready[0].id, label).not.toBe(ready[1].id);
          expect(calls(s.finish([second, first])), label).toEqual([]);
          expect(s.observed.asciiChars, label).toBe(25);
        }
      }
    }
  }
});

test("property: Responses argument snapshots and itemless done events follow stable IDs even when the index is missing or reused", () => {
  for (const identity of ["call_id", "item_id"]) {
    for (const index of [undefined, 0]) {
      const s = open("messages");
      const emitted = [...s.send(added(a, 0)), ...s.send(added(b, 0))];
      const key = (item: typeof a) =>
        identity === "call_id" ? { call_id: item.call_id } : { item_id: item.id };
      for (const item of [b, a]) {
        emitted.push(
          ...s.send({
            type: "response.function_call_arguments.done",
            output_index: index,
            ...key(item),
            arguments: item.arguments,
          }),
        );
        emitted.push(
          ...s.send({ type: "response.output_item.done", output_index: index, ...key(item) }),
        );
      }
      const label = JSON.stringify({ identity, index });
      expect(
        emitted.flatMap((event) => event.content_block?.id ?? []),
        label,
      ).toEqual(["call_a", "call_b"]);
      expect(
        emitted.flatMap((event) => event.delta?.partial_json ?? []),
        label,
      ).toEqual(['{"n":1}', '{"n":2}']);
      expect(
        s.finish([a, b]).filter((event) => event.content_block),
        label,
      ).toEqual([]);
    }
  }
});

test("property: a final-only Responses tool survives when a streamed call moved into its place", () => {
  for (const index of [0, 1]) {
    for (const id of ["call_id", "id"] as const) {
      const streamed = { ...a, [id]: undefined };
      const terminal = index === 0 ? [b, streamed] : [streamed, b];
      const s = open();
      const events = [...s.send(done(streamed, index)), ...s.finish(terminal)];
      expect(
        calls(events).map((call) => call.name),
        JSON.stringify({ index, id }),
      ).toEqual(["first", "second"]);
    }
  }
});

test("property: a real Responses output index never aliases a redirected tool slot", () => {
  for (const index of [1, 1_000_000_000, Number.MAX_SAFE_INTEGER]) {
    const c = { ...b, id: "fc_c", call_id: "call_c", name: "third", arguments: '{"n":3}' };
    const s = open("chat");
    const frames = [added(a, 0), done(a, 0), added(b, 0), done(b, 0), done(c, index)];
    const events = [...frames.flatMap(s.send), ...s.finish([])];
    const deltas = events.flatMap((event) => event.choices[0].delta.tool_calls ?? []);
    expect(
      deltas.flatMap((delta) => delta.id ?? []),
      String(index),
    ).toEqual(["call_a", "call_b", "call_c"]);
    expect(deltas.map((delta) => delta.function.arguments).join(""), String(index)).toBe(
      '{"n":1}{"n":2}{"n":3}',
    );
  }
});

test("property: an unrelated itemless Responses done marker cannot cut off a tool or hide its terminal identity", () => {
  for (const started of [true, false]) {
    const s = open();
    const events = [
      ...(started ? s.send(added(a, 0)) : []),
      ...s.send({ type: "response.function_call_arguments.delta", item_id: a.id, delta: '{"n":' }),
      ...s.send({ type: "response.output_item.done", item_id: started ? "msg_other" : a.id }),
      ...s.send({ type: "response.function_call_arguments.delta", item_id: a.id, delta: "1}" }),
      ...s.finish([a]),
    ];
    expect(calls(events), String(started)).toEqual([
      { id: "call_a", name: "first", args: { n: 1 } },
    ]);
  }
});

test("property: distinct Responses call IDs survive a provider that reuses the same item ID", () => {
  for (const itemId of [a.id, undefined]) {
    const s = open();
    const first = { ...a, id: itemId };
    const second = { ...b, id: itemId };
    const events = [
      ...[added(first, 0), added(second, 0), done(second, 0), done(first, 0)].flatMap(s.send),
      ...s.finish([]),
    ];
    expect(
      calls(events).map((call) => call.id),
      String(itemId),
    ).toEqual(["call_a", "call_b"]);
  }
});

test("property: anonymous Responses calls sharing an index are not executed again on terminal replay", () => {
  for (const anonymous of ["first", "second", "both"]) {
    const first = anonymous === "second" ? a : { ...a, id: undefined, call_id: undefined };
    const second = anonymous === "first" ? b : { ...b, id: undefined, call_id: undefined };
    for (const index of [0, undefined]) {
      const s = open();
      const frames = [
        added(first, index),
        done(first, index),
        added(second, index),
        done(second, index),
      ];
      const emitted = calls(frames.flatMap(s.send));
      const label = JSON.stringify({ anonymous, index });
      expect(
        emitted.map((call) => call.name),
        label,
      ).toEqual(["first", "second"]);
      expect(calls(s.finish([first, second])), label).toEqual([]);
      expect(s.observed.asciiChars, label).toBe(25);
    }
  }
});

test("property: an unsent Responses tool uses a call ID first supplied at completion even with no new arguments", () => {
  for (const target of ["messages", "gemini"] as const) {
    for (const index of [0, undefined]) {
      for (let cut = 0; cut <= a.arguments.length; cut++) {
        const s = open(target);
        const emitted = [...s.send(added({ ...a, call_id: undefined }, index))];
        if (cut)
          emitted.push(
            ...s.send({
              type: "response.function_call_arguments.delta",
              output_index: index,
              item_id: a.id,
              delta: a.arguments.slice(0, cut),
            }),
          );
        emitted.push(...s.send(done(a, index)));
        const ids =
          target === "messages"
            ? emitted.flatMap((event) => event.content_block?.id ?? [])
            : calls(emitted).map((call) => call.id);
        expect(ids, `target=${target} index=${index} cut=${cut}`).toEqual([a.call_id]);
        expect(
          s
            .finish([a])
            .flatMap((event) => event.content_block ?? event.candidates?.[0]?.content?.parts ?? []),
        ).toEqual([]);
      }
    }
  }
});

test("property: sparse anonymous Responses calls do not run twice when the terminal snapshot assigns IDs", () => {
  for (const index of [0, 7, undefined]) {
    for (const count of [1, 2, 4]) {
      const items = Array.from({ length: count }, (_, n) => ({
        ...a,
        name: "f" + n,
        arguments: JSON.stringify({ n }),
        id: undefined,
        call_id: undefined,
      }));
      for (const finalIds of [false, true]) {
        const s = open();
        const emitted = calls(
          items.flatMap((item) => [...s.send(added(item, index)), ...s.send(done(item, index))]),
        );
        const label = `index=${index} count=${count} finalIds=${finalIds}`;
        expect(emitted, label).toMatchObject(items.map(({ name }, n) => ({ name, args: { n } })));
        const snapshot = finalIds
          ? items.map((item, n) => ({ ...item, call_id: "id" + n }))
          : items;
        expect(calls(s.finish(snapshot)), label).toEqual([]);
        expect(s.observed.asciiChars, label).toBe(count * 9);
      }
    }
  }
});

test("property: a Responses name first supplied after the argument deltas can still release one complete tool", () => {
  for (const where of ["snapshot", "terminal"]) {
    for (let cut = 1; cut <= a.arguments.length; cut++) {
      const s = open();
      const unnamed = { ...a, name: undefined };
      const events = [
        ...s.send(added(unnamed, 0)),
        ...s.send({
          type: "response.function_call_arguments.delta",
          item_id: a.id,
          delta: a.arguments.slice(0, cut),
        }),
        ...s.send({
          type: "response.function_call_arguments.done",
          item_id: a.id,
          name: where === "snapshot" ? a.name : undefined,
          arguments: a.arguments,
        }),
        ...s.send(done(unnamed, 0)),
        ...s.finish(where === "terminal" ? [a] : []),
      ];
      expect(calls(events), `where=${where} cut=${cut}`).toEqual([
        { id: a.call_id, name: a.name, args: { n: 1 } },
      ]);
      expect(s.observed.asciiChars).toBe(12);
    }
  }
});
