import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { fastUuidV7 } from "@gateway/db";
import { verifier } from "@gateway/runtime";
import { deleteExpiredResponseEvents } from "../../apps/worker/src/stored-responses-job.ts";
import { waitFor } from "./v6-test-infra.ts";
import {
  resetUpstream,
  startConversationGateways,
  stopConversationGateways,
  type Json,
  CLAUDE,
  KEY_PEPPER,
  call,
  charges,
  events,
  holdUpstream,
  infra,
  respond,
  seedCustomer,
  send,
  settledStatus,
  servers,
  upstream,
} from "./conversation-gateway-fixture.ts";

beforeAll(startConversationGateways, 60_000);
beforeEach(resetUpstream);
afterAll(stopConversationGateways, 60_000);

describe("conversations", () => {
  test("each turn is added to the conversation and sent to a Claude upstream", async () => {
    const { rawKey } = await seedCustomer();
    const conversation = await send(rawKey, "POST", "/v1/conversations", {
      metadata: { topic: "demo" },
      items: [{ role: "user", content: "My name is Ada." }],
    });
    expect(conversation).toMatchObject({ object: "conversation", metadata: { topic: "demo" } });
    const first = await respond(rawKey, { conversation: conversation.id, input: "hello" });
    expect(first.conversation).toEqual({ id: conversation.id });
    await respond(rawKey, { conversation: { id: conversation.id }, input: "again", store: false });
    expect(upstream.requests[1]).not.toHaveProperty("conversation");
    const text = (message: Json) => message.content.map((part: Json) => part.text).join("|");
    expect(upstream.requests[1].messages.map(text).join("|")).toBe(
      "My name is Ada.|hello|claude says hi|again",
    );
    const list = await send(
      rawKey,
      "GET",
      `/v1/conversations/${conversation.id}/items?order=asc&limit=4`,
    );
    expect(list.has_more).toBe(true);
    expect(list.data.map((item: Json) => [item.role, item.content[0].text])).toEqual([
      ["user", "My name is Ada."],
      ["user", "hello"],
      ["assistant", "claude says hi"],
      ["user", "again"],
    ]);
    const rest = await send(
      rawKey,
      "GET",
      `/v1/conversations/${conversation.id}/items?order=asc&after=${list.last_id}`,
    );
    expect(rest).toMatchObject({ has_more: false, data: [{ role: "assistant" }] });
  });

  test("items and metadata can be changed, and a deleted conversation is gone", async () => {
    const { rawKey } = await seedCustomer();
    const { id } = await send(rawKey, "POST", "/v1/conversations", {});
    const added = await send(rawKey, "POST", `/v1/conversations/${id}/items`, {
      items: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "keep" }] },
        { type: "message", role: "user", content: "drop" },
      ],
    });
    const [kept, dropped] = added.data;
    expect(await send(rawKey, "GET", `/v1/conversations/${id}/items/${kept.id}`)).toEqual(kept);
    expect(
      await send(rawKey, "DELETE", `/v1/conversations/${id}/items/${dropped.id}`),
    ).toMatchObject({ id, object: "conversation" });
    await send(rawKey, "GET", `/v1/conversations/${id}/items/${dropped.id}`, undefined, 404);
    await respond(rawKey, { conversation: id, input: "x" });
    expect(JSON.stringify(upstream.requests[0].messages)).not.toContain("drop");
    const updated = await send(rawKey, "POST", `/v1/conversations/${id}`, { metadata: { a: "b" } });
    expect(updated.metadata).toEqual({ a: "b" });
    expect(await send(rawKey, "GET", `/v1/conversations/${id}`)).toEqual(updated);
    expect(await send(rawKey, "DELETE", `/v1/conversations/${id}`)).toEqual({
      id,
      object: "conversation.deleted",
      deleted: true,
    });
    await respond(rawKey, { conversation: id, input: "x" }, 404);
    expect(upstream.requests).toHaveLength(1);
  });

  test("conversations are encrypted and invisible to other organizations", async () => {
    const owner = await seedCustomer();
    const stranger = await seedCustomer();
    const secret = "the-launch-code-is-0451";
    const { id } = await send(owner.rawKey, "POST", "/v1/conversations", {
      metadata: { secret },
      items: [{ role: "user", content: secret }],
    });
    const rows = await infra!.db<{ payload: string; metadata: string }[]>`
      SELECT i.payload, c.metadata
      FROM public.conversation_items i JOIN public.conversations c ON c.id = i.conversation_id
      WHERE c.organization_id = ${owner.orgId}::uuid
    `;
    expect(rows).toHaveLength(1);
    for (const value of [rows[0]!.payload, rows[0]!.metadata])
      expect(Buffer.from(value.slice(6), "base64").toString("latin1")).not.toContain(secret);
    await send(owner.rawKey, "GET", `/v1/conversations/${id}`);
    await send(stranger.rawKey, "GET", `/v1/conversations/${id}`, undefined, 404);
    await send(stranger.rawKey, "DELETE", `/v1/conversations/${id}`, undefined, 404);
    await respond(stranger.rawKey, { conversation: id, input: "tell me" }, 404);
  });

  test("a failed request adds nothing to the conversation", async () => {
    const { rawKey } = await seedCustomer();
    const { id } = await send(rawKey, "POST", "/v1/conversations", {});
    upstream.status = 400;
    expect(
      (await call(rawKey, "POST", "/v1/responses", { model: CLAUDE, conversation: id, input: "x" }))
        .ok,
    ).toBe(false);
    expect((await send(rawKey, "GET", `/v1/conversations/${id}/items`)).data).toEqual([]);
    upstream.status = 200;
    await respond(rawKey, { conversation: id, input: "x" });
    expect((await send(rawKey, "GET", `/v1/conversations/${id}/items`)).data).toHaveLength(2);
  });

  test("combinations that would lose or leak history are refused", async () => {
    const { rawKey } = await seedCustomer();
    const { id } = await send(rawKey, "POST", "/v1/conversations", {});
    const turn = await respond(rawKey, { conversation: id, input: "x" });
    await respond(rawKey, { previous_response_id: turn.id, input: "y" }, 400);
    await respond(rawKey, { conversation: id, input: "y", provider: { zdr: true } }, 400);
    expect(upstream.requests).toHaveLength(1);
  });
});

describe("background responses", () => {
  test("the request returns at once and the result can be polled on another gateway", async () => {
    const { orgId, rawKey } = await seedCustomer();
    const release = holdUpstream();
    const queued = await respond(rawKey, { background: true, input: "slow" });
    expect(queued).toMatchObject({ status: "queued", background: true, output: [] });
    await waitFor(async () => (upstream.requests.length ? true : null));
    expect(upstream.requests[0]).not.toHaveProperty("background");
    const polled = (await (
      await call(rawKey, "GET", `/v1/responses/${queued.id}`, undefined, 1)
    ).json()) as Json;
    expect(polled.status).toBe("in_progress");
    release();
    const done = await settledStatus(rawKey, queued.id);
    expect(done).toMatchObject({
      id: queued.id,
      status: "completed",
      background: true,
      output: [{ content: [{ text: "claude says hi" }] }],
    });
    const rows = await waitFor(async () => {
      const found = await charges(orgId);
      return found.length ? found : null;
    });
    expect([...rows]).toEqual([{ response_id: queued.id, output_tokens: "5" }]);
    await respond(rawKey, { previous_response_id: queued.id, input: "next" });
    expect(JSON.stringify(upstream.requests[1].messages)).toContain("claude says hi");
  });

  async function checkReplay(rawKey: string, all: Json[]) {
    const id = all[0].response.id;
    for (const instance of [0, 1]) {
      for (const cursor of [
        undefined,
        ...all.map((event) => event.sequence_number),
        Number.MAX_SAFE_INTEGER,
      ]) {
        const query = cursor === undefined ? "" : `&starting_after=${cursor}`;
        const replay = await call(
          rawKey,
          "GET",
          `/v1/responses/${id}?stream=true${query}`,
          undefined,
          instance,
        );
        const wire = await replay.text();
        expect(replay.status, wire).toBe(200);
        const expected = all.filter(
          (event) => cursor === undefined || event.sequence_number > cursor,
        );
        expect(events(wire), `gateway ${instance}, cursor ${cursor}`).toEqual(expected);
      }
    }
  }

  test("property: a dropped stream resumes on either gateway with exactly the suffix after every cursor", async () => {
    const { rawKey, orgId } = await seedCustomer();
    const release = holdUpstream();
    const abort = new AbortController();
    const response = await call(
      rawKey,
      "POST",
      "/v1/responses",
      { model: CLAUDE, background: true, stream: true, input: "slow" },
      0,
      abort.signal,
    );
    const reader = response.body!.getReader();
    let wire = "";
    try {
      while (!wire.includes('"first "')) {
        const part = await reader.read();
        if (part.done) throw new Error("Background stream ended before first content");
        wire += new TextDecoder().decode(part.value);
      }
    } finally {
      abort.abort();
      reader.releaseLock();
      release();
    }
    const seen = events(wire.slice(0, wire.lastIndexOf("\n\n") + 2));
    const last = seen.at(-1);
    const id = seen[0].response.id;
    const resumed = await call(
      rawKey,
      "GET",
      `/v1/responses/${id}?stream=true&starting_after=${last.sequence_number}`,
      undefined,
      1,
    );
    const all = [...seen, ...events(await resumed.text())];
    expect(all.map((event) => event.sequence_number)).toEqual(all.map((_, index) => index));
    expect(all.at(-1)).toMatchObject({ type: "response.completed", response: { id } });
    const text = all
      .filter((event) => event.type === "response.output_text.delta")
      .map((event) => event.delta);
    expect(text.join("")).toBe("first second");
    await checkReplay(rawKey, all);
    const { db } = infra!;
    await db`
      DELETE FROM public.stored_response_events e USING public.stored_responses r
      WHERE e.response_id = r.id AND r.organization_id = ${orgId}::uuid
        AND e.first_sequence > ${last.sequence_number}
    `;
    await db`
      UPDATE public.stored_responses SET status = 'in_progress', heartbeat_at = now() - interval '2 minutes'
      WHERE organization_id = ${orgId}::uuid
    `;
    const interrupted = await call(rawKey, "GET", `/v1/responses/${id}?stream=true`);
    const partial = events(await interrupted.text());
    expect(partial.slice(0, -1)).toEqual(seen);
    expect(partial.at(-1)).toMatchObject({
      type: "response.failed",
      sequence_number: last.sequence_number + 1,
      response: { id, status: "failed" },
    });
    await checkReplay(rawKey, partial);
    await db`DELETE FROM public.stored_response_events e USING public.stored_responses r
      WHERE e.response_id = r.id AND r.organization_id = ${orgId}::uuid`;
    const path = `/v1/responses/${id}?stream=true`;
    const empty = await call(rawKey, "GET", path);
    const first = events(await empty.text());
    expect(empty.status).toBe(200);
    expect(first).toMatchObject([
      { type: "response.failed", sequence_number: 0, response: { id, status: "failed" } },
    ]);
    await checkReplay(rawKey, first);
    await db`UPDATE public.stored_responses SET created_at = now() - interval '2 days', heartbeat_at = now() - interval '2 days' WHERE organization_id=${orgId}::uuid`;
    const expired = await call(rawKey, "GET", path);
    expect(expired.status).toBe(400);
    expect(await expired.text()).toContain("response_stream_expired");
  });

  test.each([200, 400])(
    "property: temporary event write failures preserve the exact replay after upstream HTTP %i",
    async (status) => {
      const { db } = infra!;
      upstream.status = status;
      await db.unsafe(`
      CREATE SEQUENCE public.refused_event_writes;
      GRANT USAGE ON SEQUENCE public.refused_event_writes TO PUBLIC;
      CREATE FUNCTION public.refuse_event_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('public.refused_event_writes') <= 2 THEN
          RAISE EXCEPTION 'busy' USING ERRCODE = '55P03';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_event_write BEFORE INSERT ON public.stored_response_events
        FOR EACH ROW EXECUTE FUNCTION public.refuse_event_write();
    `);
      try {
        const { rawKey } = await seedCustomer();
        const response = await call(rawKey, "POST", "/v1/responses", {
          model: CLAUDE,
          background: true,
          stream: true,
          input: "hi",
        });
        const received = events(await response.text());
        expect(received.map((event) => event.sequence_number)).toEqual(
          received.map((_, index) => index),
        );
        expect(received.at(-1)).toMatchObject({
          type: status === 200 ? "response.completed" : "response.failed",
        });
        await checkReplay(rawKey, received);
        const [writes] = await db<{ last_value: string }[]>`
        SELECT last_value::text FROM public.refused_event_writes
      `;
        expect(Number(writes!.last_value)).toBeGreaterThan(2);
      } finally {
        await db.unsafe(`
        DROP TRIGGER refuse_event_write ON public.stored_response_events;
        DROP FUNCTION public.refuse_event_write();
        DROP SEQUENCE public.refused_event_writes;
      `);
      }
    },
  );

  test.each([false, true])(
    "property: a paid background answer survives refused writes exactly once (stream=%s)",
    async (stream) => {
      const { db } = infra!;
      await db.unsafe(`
      CREATE SEQUENCE public.refused_results;
      GRANT USAGE ON SEQUENCE public.refused_results TO PUBLIC;
      CREATE FUNCTION public.refuse_result() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('public.refused_results') <= 2 THEN
          RAISE EXCEPTION 'busy' USING ERRCODE = '55P03';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_result BEFORE UPDATE ON public.stored_responses
        FOR EACH ROW WHEN (NEW.status IN ('completed', 'failed') AND OLD.status = 'in_progress')
        EXECUTE FUNCTION public.refuse_result();
    `);
      try {
        const { orgId, rawKey } = await seedCustomer();
        const response = await call(rawKey, "POST", "/v1/responses", {
          model: CLAUDE,
          background: true,
          stream,
          input: "hi",
        });
        const { id } = stream
          ? events(await response.text()).at(-1).response
          : ((await response.json()) as Json);
        expect(await settledStatus(rawKey, id)).toMatchObject({ status: "completed" });
        const stored = await (
          await call(rawKey, "GET", `/v1/responses/${id}`, undefined, 1)
        ).json();
        expect(stored).toMatchObject({
          id,
          status: "completed",
          output: [{ content: [{ text: stream ? "first second" : "claude says hi" }] }],
        });
        expect([...(await charges(orgId))]).toEqual([{ response_id: id, output_tokens: "5" }]);
        const [writes] = await db<{ last_value: string }[]>`
        SELECT last_value::text FROM public.refused_results
      `;
        expect(Number(writes!.last_value)).toBeGreaterThan(2);
      } finally {
        await db.unsafe(`
        DROP TRIGGER refuse_result ON public.stored_responses;
        DROP FUNCTION public.refuse_result();
        DROP SEQUENCE public.refused_results;
      `);
      }
    },
  );

  test.each([false, true])(
    "property: losing the commit acknowledgement adds a background turn only once (stream=%s)",
    async (stream) => {
      const { rawKey, orgId } = await seedCustomer();
      const created = (await (await call(rawKey, "POST", "/v1/conversations", {})).json()) as Json;
      const db = infra!.gatewayDb;
      const begin = db.begin;
      let broken = 0;
      db.begin = (async (...args: unknown[]) => {
        const result = await Reflect.apply(begin, db, args);
        if (typeof args[0] === "function" && broken === 0) {
          broken += 1;
          throw Object.assign(new Error("closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
        }
        return result;
      }) as typeof db.begin;
      try {
        const response = await call(rawKey, "POST", "/v1/responses", {
          model: CLAUDE,
          background: true,
          stream,
          conversation: created.id,
          input: "hi",
        });
        const turn = stream ? events(await response.text()).at(-1) : undefined;
        if (stream)
          expect(turn).toMatchObject({ type: "response.completed", response: { store: true } });
        const { id } = stream ? turn.response : ((await response.json()) as Json);
        expect(await settledStatus(rawKey, id)).toMatchObject({ status: "completed" });
        await waitFor(async () => {
          const [finished] = await infra!.db`
            SELECT id FROM public.stored_responses
            WHERE organization_id = ${orgId}::uuid AND heartbeat_at IS NULL
          `;
          return finished ?? null;
        });
        expect(broken).toBe(1);
        const items = (await (
          await call(rawKey, "GET", `/v1/conversations/${created.id}/items`)
        ).json()) as Json;
        expect(items.data).toHaveLength(2);
        expect(items.data.map((item: Json) => item.role).sort()).toEqual(["assistant", "user"]);
        expect([...(await charges(orgId))]).toEqual([{ response_id: id, output_tokens: "5" }]);
      } finally {
        db.begin = begin;
      }
    },
  );

  test.each([0, 1])(
    "property: cancellation on gateway %i stops delivery and stays terminal across retries",
    async (instance) => {
      const { rawKey, orgId } = await seedCustomer();
      const release = holdUpstream();
      try {
        const response = await call(rawKey, "POST", "/v1/responses", {
          model: CLAUDE,
          background: true,
          stream: true,
          input: "slow",
        });
        const reader = response.body!.getReader();
        try {
          let wire = "";
          while (!wire.includes('"first "')) {
            const part = await reader.read();
            if (part.done) throw new Error("Background stream ended before first content");
            wire += new TextDecoder().decode(part.value);
          }
          const { id } = events(wire.slice(0, wire.lastIndexOf("\n\n") + 2))[0].response;
          const cancel = () => call(rawKey, "POST", `/v1/responses/${id}/cancel`, {}, instance);
          expect(await (await cancel()).json()).toMatchObject({ id, status: "cancelled" });
          while (!(await reader.read()).done);
          await waitFor(async () => (upstream.aborted ? true : null));
          expect(await (await cancel()).json()).toMatchObject({ id, status: "cancelled" });
          const { rows } = {
            rows: await infra!.db`
      SELECT status, heartbeat_at FROM public.stored_responses WHERE organization_id = ${orgId}::uuid
    `,
          };
          expect(rows).toEqual([{ status: "cancelled", heartbeat_at: null }]);
        } finally {
          reader.releaseLock();
        }
      } finally {
        release();
      }
    },
  );

  test("property: a failure before the first event remains replayable exactly once across gateways", async () => {
    const { rawKey, orgId } = await seedCustomer();
    upstream.status = 400;
    const queued = await respond(rawKey, { background: true, input: "x" });
    const failed = await settledStatus(rawKey, queued.id);
    expect(failed).toMatchObject({ status: "failed", error: { message: expect.any(String) } });
    const stream = await call(rawKey, "POST", "/v1/responses", {
      model: CLAUDE,
      background: true,
      stream: true,
      input: "x",
    });
    const failure = events(await stream.text());
    expect(failure).toMatchObject([
      { type: "response.failed", sequence_number: 0, response: { status: "failed" } },
    ]);
    await checkReplay(rawKey, failure);
    await infra!
      .db`UPDATE public.stored_responses SET status = 'in_progress', heartbeat_at = now() - interval '2 minutes'
      WHERE organization_id = ${orgId}::uuid AND streamed`;
    await checkReplay(rawKey, failure);
  });

  test("a response whose gateway died is reported as failed instead of running forever", async () => {
    const { rawKey } = await seedCustomer();
    const { id } = await respond(rawKey, { background: true, input: "x" });
    await settledStatus(rawKey, id);
    const uuid = id.slice(5).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
    const beat = (age: string) => infra!.db`
      UPDATE public.stored_responses
      SET status = 'in_progress', heartbeat_at = now() - ${age}::interval
      WHERE id = ${uuid}::uuid
    `;
    await beat("5 seconds");
    expect(await send(rawKey, "GET", `/v1/responses/${id}`)).toMatchObject({
      status: "in_progress",
    });
    await beat("2 minutes");
    expect(await send(rawKey, "GET", `/v1/responses/${id}`)).toMatchObject({
      status: "failed",
      error: { code: "server_error" },
    });
  });

  test("invalid requests fail at once and only suitable responses can be cancelled or streamed", async () => {
    const { orgId, rawKey } = await seedCustomer();
    await respond(rawKey, { background: true }, 400);
    await respond(rawKey, { background: true, input: "x", provider: { zdr: true } }, 400);
    await respond(
      rawKey,
      { background: true, input: "x", background_options: { completion_window: "8h" } },
      422,
    );
    const [row] = await infra!.db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM public.stored_responses WHERE organization_id = ${orgId}::uuid
    `;
    expect(row!.count).toBe(0);
    const sync = await respond(rawKey, { input: "x" });
    await send(rawKey, "POST", `/v1/responses/${sync.id}/cancel`, {}, 400);
    await send(rawKey, "GET", `/v1/responses/${sync.id}?stream=true`, undefined, 400);
  });

  test("store:false keeps the result only for a short time", async () => {
    const { rawKey } = await seedCustomer();
    const remaining = async (store: boolean) => {
      const { id } = await respond(rawKey, { background: true, store, input: "x" });
      expect((await settledStatus(rawKey, id)).store).toBe(store);
      const uuid = id.slice(5).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
      return waitFor(async () => {
        const [row] = await infra!.db<{ minutes: number; settled: boolean }[]>`
          SELECT extract(epoch FROM expires_at - now())::float8 / 60 AS minutes,
            heartbeat_at IS NULL AS settled
          FROM public.stored_responses WHERE id = ${uuid}::uuid
        `;
        return row!.settled ? row!.minutes : null;
      });
    };
    expect(await remaining(false)).toBeLessThanOrEqual(10);
    expect(await remaining(true)).toBeGreaterThan(60 * 24 * 29);
  });

  test.each(
    [3, 35, 1200].flatMap((seconds) => [false, true].map((store) => [seconds, store] as const)),
  )(
    "property: a heartbeat with %i seconds remaining extends short deadlines and never shortens longer ones (store=%s)",
    async (seconds, store) => {
      const { orgId, rawKey } = await seedCustomer();
      const release = holdUpstream();
      const queued = await respond(rawKey, { background: true, store, input: "slow" });
      try {
        const [before] = await infra!.db<{ deadline: string; observed: string }[]>`
          UPDATE public.stored_responses SET expires_at = now() + make_interval(secs => ${seconds})
          WHERE organization_id = ${orgId}::uuid
          RETURNING expires_at::text AS deadline, heartbeat_at::text AS observed
        `;
        const renewed = await waitFor(async () => {
          const [row] = await infra!.db<{ retained: boolean; extended: boolean }[]>`
            SELECT expires_at >= ${before!.deadline}::timestamptz AS retained,
              expires_at >= heartbeat_at + interval '10 minutes' AS extended
            FROM public.stored_responses WHERE organization_id = ${orgId}::uuid
              AND heartbeat_at > ${before!.observed}::timestamptz
          `;
          return row ?? null;
        });
        expect(renewed).toEqual({ retained: true, extended: true });
      } finally {
        release();
      }
      expect(await settledStatus(rawKey, queued.id)).toMatchObject({ status: "completed", store });
    },
  );

  test("old stream events are removed while the response stays readable", async () => {
    const { rawKey } = await seedCustomer();
    const stream = await call(rawKey, "POST", "/v1/responses", {
      model: CLAUDE,
      background: true,
      stream: true,
      input: "x",
    });
    const { id } = events(await stream.text())[0].response;
    await infra!
      .db`UPDATE public.stored_response_events SET created_at = now() - interval '2 days'`;
    expect(await deleteExpiredResponseEvents(infra!.workerDb)).toBeGreaterThan(0);
    await waitFor(async () =>
      (await call(rawKey, "GET", `/v1/responses/${id}?stream=true`)).status === 400 ? true : null,
    );
    expect(await send(rawKey, "GET", `/v1/responses/${id}`)).toMatchObject({ status: "completed" });
  });
});

describe("files written by hosted code", () => {
  const tools = [{ type: "code_interpreter", container: { type: "auto" } }];

  test("a Responses client can name, download and delete a file from Claude, on any gateway", async () => {
    const { rawKey } = await seedCustomer();
    upstream.files.set("file_chart", "<b>chart</b>");
    const response = await respond(rawKey, { input: "plot", tools });
    const [annotation] = response.output.at(-1).content[0].annotations;
    expect(annotation).toMatchObject({
      type: "container_file_citation",
      file_id: "file_chart",
      filename: "chart.html",
    });
    const path = `/v1/containers/${annotation.container_id}/files/file_chart`;
    expect(await send(rawKey, "GET", path)).toMatchObject({
      object: "container.file",
      path: "/mnt/data/chart.html",
      bytes: 12,
      container_id: annotation.container_id,
    });
    const download = await call(rawKey, "GET", `${path}/content`, undefined, 1);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/octet-stream");
    expect(download.headers.get("content-disposition")).toBe("attachment");
    expect(await download.text()).toBe("<b>chart</b>");
    expect(await send(rawKey, "DELETE", path)).toMatchObject({ deleted: true });
    expect(upstream.files.size).toBe(0);
    await send(rawKey, "GET", path, undefined, 404);
    expect(new Set(upstream.fileKeys)).toEqual(new Set(upstream.messageKeys));
    expect(upstream.messageKeys).toHaveLength(1);
  });

  test("a Claude client downloads by file ID, and another organization cannot", async () => {
    const owner = await seedCustomer();
    const stranger = await seedCustomer();
    upstream.files.set("file_private", "secret");
    await send(owner.rawKey, "POST", "/v1/messages", {
      model: CLAUDE,
      max_tokens: 100,
      messages: [{ role: "user", content: "plot" }],
      tools: [{ type: "code_execution_20250825", name: "code_execution" }],
    });
    const download = (key: string) => call(key, "GET", "/v1/files/file_private/content");
    expect(await (await download(owner.rawKey)).text()).toBe("secret");
    const requests = upstream.fileKeys.length;
    expect((await download(stranger.rawKey)).status).toBe(404);
    await send(stranger.rawKey, "DELETE", "/v1/files/file_private", undefined, 404);
    expect(upstream.fileKeys).toHaveLength(requests);
    expect(upstream.files.has("file_private")).toBe(true);
  });
});

describe("uploaded files", () => {
  const submit = (rawKey: string, form: FormData) =>
    fetch(`http://127.0.0.1:${servers[0]!.port}/v1/files`, {
      method: "POST",
      headers: { authorization: `Bearer ${rawKey}` },
      body: form,
    });
  async function upload(rawKey: string, content: string | FormData = "my notes") {
    const form = typeof content === "string" ? new FormData() : content;
    if (typeof content === "string") {
      form.set("model", CLAUDE);
      form.set("file", new File([content], "notes.txt", { type: "text/plain" }));
    }
    const response = await submit(rawKey, form);
    const body = (await response.json()) as Json;
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body.id as string;
  }
  const question = (...ids: string[]) => ({
    model: CLAUDE,
    max_tokens: 100,
    messages: [
      {
        role: "user",
        content: ids.map((file_id) => ({ type: "document", source: { type: "file", file_id } })),
      },
    ],
  });

  test("property: another binary part cannot replace the uploaded file's bytes or MIME type in cost estimates", async () => {
    const { rawKey, orgId } = await seedCustomer();
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const parts = [
      ["model", CLAUDE],
      ["file", new File([bytes], "payload.bin", { type: "application/octet-stream" })],
      ["image", new File(["x"], "other.jpg", { type: "image/jpeg" })],
    ] as const;
    for (const a of parts)
      for (const b of parts) {
        if (a === b) continue;
        const order = [a, b, parts.find((item) => item !== a && item !== b)!];
        const form = new FormData();
        for (const [key, value] of order) form.set(key, value);
        const id = await upload(rawKey, form);
        const fields = order.map(([key]) => key).join(",");
        expect(upstream.files.get(id), fields).toEqual(bytes);
        const rows = await infra!.db`
        SELECT bytes::int, mime FROM public.provider_files
        WHERE organization_id = ${orgId}::uuid AND file_id = ${id}
      `;
        expect(rows, fields).toEqual([{ bytes: bytes.length, mime: "application/octet-stream" }]);
        const dispatched = upstream.fileKeys.length;
        form.append("file", new File(["extra"], "duplicate.txt"));
        const duplicate = await submit(rawKey, form);
        expect(duplicate.status, fields).toBe(400);
        expect(await duplicate.json()).toMatchObject({ error: { code: "invalid_request" } });
        expect(upstream.fileKeys, fields).toHaveLength(dispatched);
      }
  });

  test("property: all length-three file schedules retain their provider key across gateways", async () => {
    const { rawKey } = await seedCustomer();
    const first = await upload(rawKey, "first");
    const second = await upload(rawKey, "第二份");
    expect(upstream.files.get(first)).toEqual(new TextEncoder().encode("first"));
    expect(upstream.files.get(second)).toEqual(new TextEncoder().encode("第二份"));
    expect(upstream.fileKeys[0]).not.toBe(upstream.fileKeys[1]!);
    const keys = upstream.fileKeys.slice();
    const expected = [];
    for (let mask = 0; mask < 8; mask++) {
      for (let step = 0; step < 3; step++) {
        const index = (mask >> step) & 1;
        const file = index === 0 ? first : second;
        const response = await call(rawKey, "POST", "/v1/messages", question(file), step % 2);
        expect(response.status, await response.text()).toBe(200);
        expected.push(keys[index]!);
      }
      expect(upstream.messageKeys, `schedule ${mask}`).toEqual(expected);
    }
    for (const ids of [
      [first, second],
      [second, first],
      [first, first, second],
      [second, first, second],
    ]) {
      const mixed = await send(rawKey, "POST", "/v1/messages", question(...ids), 400);
      expect(mixed.error.message).toContain("different provider accounts");
      expect(upstream.messageKeys).toEqual(expected);
    }
    expect(await send(rawKey, "DELETE", `/v1/files/${first}`)).toMatchObject({ deleted: true });
    await send(rawKey, "POST", "/v1/messages", question(first), 404);
  });

  test("symptom: a customer could read another organization's file by sending its ID", async () => {
    const owner = await seedCustomer();
    const stranger = await seedCustomer();
    const id = await upload(owner.rawKey, "salaries");
    await send(owner.rawKey, "POST", "/v1/messages", question(id));
    const seen = upstream.messageKeys.length;
    const ownFile = await upload(stranger.rawKey);
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      for (const ids of [[id], [id, ownFile], [ownFile, id], [id, id]]) {
        for (const instance of [0, 1]) {
          const response = await call(stranger.rawKey, "POST", path, question(...ids), instance);
          expect(response.status, await response.text()).toBe(404);
        }
      }
    }
    const other = { ...question(id), model: "other-claude" };
    const mismatch = await send(owner.rawKey, "POST", "/v1/messages", other, 400);
    expect(mismatch.error.message).toContain("does not serve other-claude");
    await respond(
      stranger.rawKey,
      { input: [{ role: "user", content: [{ type: "input_file", file_id: id }] }] },
      404,
    );
    expect(upstream.messageKeys).toHaveLength(seen);
  });

  test.each([
    [1, 400000],
    [64, 500000],
  ])(
    "property: a file of %i bytes fits the same budget that rejects a %i byte file before dispatch",
    async (smallBytes, largeBytes) => {
      const { orgId, rawKey } = await seedCustomer();
      const small = await upload(rawKey, "x".repeat(smallBytes));
      const large = await upload(rawKey, "x".repeat(largeBytes));
      const form = new FormData();
      form.set("model", CLAUDE);
      form.set("image", new File(["x"], "small.png", { type: "image/png" }));
      form.set("file", new File(["x".repeat(largeBytes)], "big.txt", { type: "text/plain" }));
      const withImage = await upload(rawKey, form);
      const limitedKey = `sk-limited-${crypto.randomUUID()}`;
      await infra!.db`
      INSERT INTO public.api_keys (
        id, organization_id, name, key_prefix, key_hash, spend_limit_atoms, spend_limit_window
      )
      VALUES (
        ${fastUuidV7()}::uuid, ${orgId}::uuid, 'limited', 'sk-limited',
        ${verifier(limitedKey, KEY_PEPPER)}, 50000000, 'LIFETIME'
      )
    `;
      await send(limitedKey, "POST", "/v1/messages", question(small));
      for (const id of [large, withImage]) {
        const refused = await call(limitedKey, "POST", "/v1/messages", question(id));
        expect(refused.status, id).toBe(402);
        expect((await refused.json()).error.message).toContain("limit");
      }
      expect(upstream.messageKeys).toHaveLength(1);
    },
  );
});
