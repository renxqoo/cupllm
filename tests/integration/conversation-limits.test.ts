import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  resetUpstream,
  startConversationGateways,
  stopConversationGateways,
  type Json,
  call,
  infra,
  respond,
  seedCustomer,
  send,
  servers,
  upstream,
} from "./conversation-gateway-fixture.ts";

beforeAll(startConversationGateways, 60_000);
beforeEach(resetUpstream);
afterAll(stopConversationGateways, 60_000);

describe("conversation limits", () => {
  const message = (text: string) => ({ type: "message", role: "user", content: text });
  const usage = async (orgId: string) => {
    const [row] = await infra!.db<{ counted: number; actual: number }[]>`
      SELECT
        coalesce(sum(c.bytes), 0)::float8 AS counted,
        coalesce(sum(octet_length(c.metadata) + (
          SELECT coalesce(sum(octet_length(i.payload)), 0)
          FROM public.conversation_items i WHERE i.conversation_id = c.id
        )), 0)::float8 AS actual
      FROM public.conversations c WHERE c.organization_id = ${orgId}::uuid
    `;
    return row!;
  };

  test("symptom: conversation writes ignored the organization RPM limit", async () => {
    const { orgId, rawKey } = await seedCustomer();
    const free = await seedCustomer();
    await infra!.db`UPDATE public.organizations SET rpm_limit = 4 WHERE id = ${orgId}::uuid`;
    const { id } = await send(rawKey, "POST", "/v1/conversations", {});
    await send(rawKey, "POST", `/v1/conversations/${id}`, { metadata: { a: "b" } });
    await send(rawKey, "POST", `/v1/conversations/${id}/items`, { items: [message("x")] });
    await respond(rawKey, { input: "counts too" });
    const refused = await call(rawKey, "POST", "/v1/conversations", {});
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await refused.json()) as Json).error).toMatchObject({
      code: "rate_limit_exceeded",
      details: { scope: "org", limit_kind: "rpm", limit: 4 },
    });
    expect((await respond(rawKey, { input: "shared" }, 429)).error.code).toBe(
      "rate_limit_exceeded",
    );
    await send(rawKey, "GET", `/v1/conversations/${id}`);
    await send(rawKey, "DELETE", `/v1/conversations/${id}`);
    for (let count = 0; count < 6; count++)
      await send(free.rawKey, "POST", "/v1/conversations", {});
  });

  test("symptom: one organization could store conversations without limit", async () => {
    const { orgId, rawKey } = await seedCustomer();
    const other = await seedCustomer();
    const big = message("x".repeat(300_000));
    const first = await send(rawKey, "POST", "/v1/conversations", { items: [big] });
    const second = await send(rawKey, "POST", "/v1/conversations", {});
    await send(rawKey, "POST", `/v1/conversations/${second.id}/items`, { items: [big] });
    const before = await usage(orgId);
    for (const path of ["/v1/conversations", `/v1/conversations/${second.id}/items`]) {
      const { error } = await send(rawKey, "POST", path, { items: [big] }, 403);
      expect(error.code).toBe("conversation_storage_full");
      expect(error.details.limit_bytes).toBe(1024 * 1024);
    }
    expect(await usage(orgId)).toEqual(before);
    await send(other.rawKey, "POST", "/v1/conversations", { items: [big] });
    await send(rawKey, "DELETE", `/v1/conversations/${first.id}`);
    await send(rawKey, "POST", "/v1/conversations", { items: [big] });
  });

  test("parallel writes cannot pass the storage limit together", async () => {
    const { orgId, rawKey } = await seedCustomer();
    const statuses = await Promise.all(
      Array.from({ length: 8 }, async (_, index) => {
        const items = [message("x".repeat(150_000))];
        const response = await call(
          rawKey,
          "POST",
          "/v1/conversations",
          { items },
          index % servers.length,
        );
        await response.body?.cancel();
        return response.status;
      }),
    );
    expect(new Set(statuses)).toEqual(new Set([200, 403]));
    expect((await usage(orgId)).counted).toBeLessThanOrEqual(1024 * 1024);
  });

  test("a full organization is refused before the upstream call and a running turn is kept", async () => {
    const { orgId, rawKey } = await seedCustomer();
    const filler = await send(rawKey, "POST", "/v1/conversations", {
      items: [message("x".repeat(700_000))],
    });
    const { id } = await send(rawKey, "POST", "/v1/conversations", {});
    await respond(rawKey, { input: "y".repeat(100_000), conversation: id });
    const page = await send(rawKey, "GET", `/v1/conversations/${id}/items`);
    expect(page.data).toHaveLength(2);
    expect((await usage(orgId)).counted).toBeGreaterThan(1024 * 1024);
    const calls = upstream.requests.length;
    const { error } = await respond(rawKey, { input: "again", conversation: id }, 403);
    expect(error.code).toBe("conversation_storage_full");
    expect(upstream.requests).toHaveLength(calls);
    await send(rawKey, "DELETE", `/v1/conversations/${filler.id}`);
    await respond(rawKey, { input: "again", conversation: id });
  });

  test("property: a full organization can shrink metadata but growth rolls back with its byte count", async () => {
    const { orgId, rawKey } = await seedCustomer();
    const { id } = await send(rawKey, "POST", "/v1/conversations", {
      metadata: { label: "initial" },
    });
    await send(rawKey, "POST", "/v1/conversations", { items: [message("x".repeat(700_000))] });
    await respond(rawKey, { input: "y".repeat(100_000), conversation: id });
    const path = `/v1/conversations/${id}`;
    const before = await usage(orgId);
    expect(before.counted).toBeGreaterThan(1024 * 1024);
    for (const label of ["a".repeat(64), "杯".repeat(512)]) {
      const { error } = await send(rawKey, "POST", path, { metadata: { label } }, 403);
      expect(error.code).toBe("conversation_storage_full");
      expect(await usage(orgId)).toEqual(before);
      expect((await send(rawKey, "GET", path)).metadata).toEqual({ label: "initial" });
    }
    expect((await send(rawKey, "POST", path, { metadata: {} })).metadata).toEqual({});
    const after = await usage(orgId);
    expect(after.counted).toBeLessThan(before.counted);
    expect(after.counted).toBe(after.actual);
  });

  test("property: every prefix of append, metadata and removal schedules preserves byte accounting and item order", async () => {
    const { orgId, rawKey } = await seedCustomer();
    const actions = ["append", "metadata", "remove"] as const;
    for (const first of actions)
      for (const second of actions)
        for (const third of actions) {
          const { id } = await send(rawKey, "POST", "/v1/conversations", {});
          const path = `/v1/conversations/${id}`;
          const items = `${path}/items`;
          const initial = await send(rawKey, "POST", items, {
            items: ["one", "二", "🍵"].map(message),
          });
          const ids = initial.data.map((item: Json) => item.id) as string[];
          expect(ids).toHaveLength(3);
          const schedule = [first, second, third];
          for (const [step, action] of schedule.entries()) {
            const label = `${schedule.join(",")} step ${step}`;
            if (action === "append") {
              const added = await send(rawKey, "POST", items, {
                items: [message("杯".repeat(step + 1))],
              });
              expect(added.data, label).toHaveLength(1);
              ids.push(added.data[0].id);
            } else if (action === "metadata") {
              const metadata = { label: "茶".repeat(step === 1 ? 1 : 10 + step) };
              expect((await send(rawKey, "POST", path, { metadata })).metadata, label).toEqual(
                metadata,
              );
            } else {
              await send(rawKey, "DELETE", `${items}/${ids.shift()}`);
            }
            const { counted, actual } = await usage(orgId);
            expect(counted, label).toBe(actual);
            const page = await send(rawKey, "GET", `${items}?order=asc`);
            expect(
              page.data.map((item: Json) => item.id),
              label,
            ).toEqual(ids);
          }
          await send(rawKey, "DELETE", path);
          expect(await usage(orgId)).toEqual({ counted: 0, actual: 0 });
        }
  });

  test("the counted bytes follow every change to a conversation", async () => {
    const { orgId, rawKey } = await seedCustomer();
    const check = async () => {
      const { counted, actual } = await usage(orgId);
      expect(counted).toBe(actual);
      return counted;
    };
    const { id } = await send(rawKey, "POST", "/v1/conversations", { metadata: { a: "b" } });
    const empty = await check();
    const { data } = await send(rawKey, "POST", `/v1/conversations/${id}/items`, {
      items: [message("one"), message("two two")],
    });
    expect(await check()).toBeGreaterThan(empty);
    await send(rawKey, "POST", `/v1/conversations/${id}`, { metadata: { a: "b".repeat(400) } });
    await check();
    await respond(rawKey, { input: "turn", conversation: id });
    await check();
    await Promise.all(
      data.map((item: Json) => send(rawKey, "DELETE", `/v1/conversations/${id}/items/${item.id}`)),
    );
    await check();
  });
});
