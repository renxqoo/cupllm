import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  createSystemEventSpool,
  flushSystemEvents,
  reportSystemEvent,
  restoreSystemEvents,
  useSystemEventSpool,
} from "@gateway/db";
import type { SQL } from "bun";
import {
  createConsoleApps,
  loadConsoleConfig,
  type ConsoleAppsInstance,
} from "../../apps/console-api/src/index.ts";
import { deleteExpiredSystemEvents } from "../../apps/worker/src/system-events-job.ts";
import {
  chatAnswer,
  startBillingAccuracyFixture,
  type BillingAccuracyFixture,
  type Json,
} from "./billing-accuracy-fixture.ts";
import { expectJson, extractCookie } from "./v6-console-test-harness.ts";
import { waitFor } from "./v6-test-infra.ts";

const ORIGIN = "http://127.0.0.1:18193";
const usage = { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 };
let fx: BillingAccuracyFixture;
let apps: ConsoleAppsInstance;
let cookie = "";

const admin = (method: "GET" | "POST", path: string, body?: Json) =>
  apps.adminApp.request(`${ORIGIN}/admin/v1${path}`, {
    method,
    headers: {
      cookie,
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const read = async (path: string) => expectJson<Json>(await admin("GET", path), 200);

beforeAll(async () => {
  fx = await startBillingAccuracyFixture([
    { name: "deepseek-chat", preset: "deepseek" },
    { name: "yuan-m", preset: "deepseek", supplierCurrency: "CNY" },
  ]);
  apps = createConsoleApps({
    db: fx.infra.consoleDb,
    config: loadConsoleConfig({
      DATABASE_URL: fx.infra.databaseUrl,
      REDIS_URL: fx.infra.redisUrl,
      REDIS_KEY_PREFIX: "stg_visibility_console",
      ENCRYPTION_KEYS: `v1:${"0123456789abcdef".repeat(4)}`,
      KEY_PEPPER: "operational-visibility-pepper",
      INSECURE_LOCAL_DEV: "1",
      CLIENT_ORIGIN: "http://127.0.0.1:18192",
      ADMIN_ORIGIN: ORIGIN,
    }),
  });
  await apps.start();
  const signedIn = await admin("POST", "/quickstart/bootstrap", {
    admin_email: "visibility@example.com",
    admin_password: "Visibility-Pass-1",
    admin_name: "Admin",
    channel_name: "bootstrap",
    provider_preset: "openai",
    base_url: "http://127.0.0.1:9",
    api_key: "sk-bootstrap",
    models: [
      {
        public_id: "bootstrap-m",
        upstream_model_id: "bootstrap-m",
        supplier_rates_usd: { input: "1", output: "2" },
        customer_rates_usd: { input: "1", output: "2" },
      },
    ],
    create_demo_api_key: false,
  });
  expect(signedIn.status, await signedIn.clone().text()).toBeLessThan(300);
  cookie = extractCookie(signedIn, "stg_admin_session");
}, 60_000);

beforeEach(async () => {
  await fx.db`DELETE FROM public.system_events`;
});

afterAll(async () => {
  await apps?.close();
  await fx?.stop();
}, 30_000);

const ask = async (rawKey: string, model: string) => {
  const response = await fx.send(rawKey, { model, messages: [{ role: "user", content: "hi" }] });
  expect(response.status, await response.text()).toBe(200);
};
const loggedFor = (orgId: string) =>
  waitFor(async () => {
    const { items } = await read(`/request-logs?organization_id=${orgId}&notice=any`);
    return items.length ? items : null;
  });

test("symptom: an answer the gateway repaired left no trace that an administrator could see", async () => {
  const { orgId, rawKey } = await fx.seedCustomer();
  fx.upstream.reply = () => chatAnswer(usage);
  await ask(rawKey, "deepseek-chat");
  fx.upstream.reply = async () => {
    const bytes = Buffer.from(await chatAnswer(usage, { content: "damaged #" }).arrayBuffer());
    bytes[bytes.indexOf("#")] = 0xff;
    return new Response(bytes, { headers: { "content-type": "application/json" } });
  };
  await ask(rawKey, "deepseek-chat");

  const [log, ...others] = await loggedFor(orgId);
  expect(others).toEqual([]);
  expect(log).toMatchObject({ http_status: 200, notices: [{ code: "invalid_utf8" }] });
  expect((await read(`/request-logs?organization_id=${orgId}`)).items).toHaveLength(1);
  expect((await read(`/request-logs?organization_id=${orgId}&notice=citation`)).items).toEqual([]);
  expect(
    (await read(`/request-logs?organization_id=${orgId}&notice=invalid_utf8`)).items,
  ).toHaveLength(1);
  expect((await read(`/request-logs/${log.request_id}`)).request_log.notices).toEqual(log.notices);

  const health = await read(`/channels/health/summary?window=1h&channel_id=${log.channel_id}`);
  expect(health.items[0]).toMatchObject({ adapted_requests: 1 });
});

test("symptom: a cost that could not be priced was only written to the server log", async () => {
  await fx.db`DELETE FROM public.fx_rate_versions WHERE base_currency = 'CNY' OR quote_currency = 'CNY'`;
  const { orgId, rawKey } = await fx.seedCustomer();
  fx.upstream.reply = () => chatAnswer(usage);
  const response = await fx.send(
    rawKey,
    { model: "yuan-m", messages: [{ role: "user", content: "hi" }] },
    { baseUrl: await fx.startGateway("gw-visibility-no-rate") },
  );
  expect(response.status, await response.text()).toBe(200);

  const [log] = await loggedFor(orgId);
  expect(log.notices).toEqual([
    { code: "supplier_unpriced", detail: expect.stringContaining("CNY") },
  ]);
  const listed = await waitFor(async () => {
    const page = await read("/system-events?status=OPEN&service=gateway");
    return page.total ? page : null;
  });
  expect(listed.items).toMatchObject([
    {
      code: "charge_unpriced",
      severity: "ERROR",
      subject: "supplier:yuan-m",
      occurrences: 1,
      detail: { organization_id: orgId, request_id: log.request_id },
      resolved_at: null,
    },
  ]);
});

test("a repeated event is one entry, and it returns after being resolved if it happens again", async () => {
  const db = fx.infra.gatewayDb;
  const report = (subject: string) =>
    reportSystemEvent(db, {
      service: "gateway",
      code: "channel_key_decrypt_failed",
      subject,
      error: new Error(`bad key\0 ${subject}`),
    });
  report("key-a");
  report("key-a");
  report("key-b");
  await flushSystemEvents(db);
  const open = await read("/system-events?status=OPEN");
  expect(open.total).toBe(2);
  const first = open.items.find((event: Json) => event.subject === "key-a");
  expect(first).toMatchObject({ occurrences: 2, message: "bad key key-a" });
  const actions = await read("/overview/action-items");
  expect(actions.counts.open_system_events).toBe(2);

  const { event } = await expectJson<Json>(
    await admin("POST", `/system-events/${first.id}/resolve`),
    200,
  );
  expect(event.resolved_at).toEqual(expect.any(String));
  expect((await read("/system-events?status=RESOLVED")).items).toMatchObject([{ id: first.id }]);
  expect((await read("/overview/action-items")).counts.open_system_events).toBe(1);
  const [audit] = await fx.db<{ target_id: string }[]>`
    SELECT target_id FROM public.admin_audit_logs WHERE action = 'system_event.resolve'
  `;
  expect(audit?.target_id).toBe(first.id);

  report("key-a");
  await flushSystemEvents(db);
  const again = await read("/system-events?status=OPEN");
  expect(again.items[0]).toMatchObject({
    id: first.id,
    occurrences: 3,
    resolved_at: null,
    resolved_by_user_id: null,
  });
});

test("events are listed page by page, and resolving an unknown one is refused", async () => {
  const db = fx.infra.workerDb;
  for (const subject of ["a", "b", "c"]) {
    reportSystemEvent(db, { service: "worker", code: "worker_job_failed", subject });
    await flushSystemEvents(db);
  }
  const seen: string[] = [];
  let next = "";
  do {
    const page = await read(`/system-events?limit=2${next}`);
    seen.push(...page.items.map((event: Json) => event.subject));
    next = page.next_cursor ? `&${new URLSearchParams(page.next_cursor)}` : "";
  } while (next);
  expect(seen).toEqual(["c", "b", "a"]);
  const missing = await admin("POST", `/system-events/${crypto.randomUUID()}/resolve`);
  expect(missing.status).toBe(404);
  expect(((await missing.json()) as Json).error.code).toBe("system_event_not_found");
});

test.each([1, 3, 9])(
  "replaying %i events after losing the Redis acknowledgment cannot duplicate counts or replace the latest detail",
  async (count) => {
    const db = fx.infra.workerDb;
    const subject = crypto.randomUUID();
    const entries = Array.from({ length: count }, (_, index) =>
      JSON.stringify({
        id: crypto.randomUUID(),
        service: "worker",
        code: "worker_job_failed",
        subject,
        message: "early",
        detail: { index },
        occurrences: 2,
        first_seen_at: "2026-02-01T00:00:00.000Z",
        last_seen_at: "2026-02-02T00:00:00.000Z",
      }),
    );
    let lost = true;
    const spool = {
      push: async () => {},
      peek: async () => entries.slice(),
      acknowledge: async (batch: readonly string[]) => {
        if (lost) {
          lost = false;
          throw new Error("ack unavailable");
        }
        entries.splice(0, batch.length);
      },
      close: () => {},
    };
    useSystemEventSpool(db, spool);
    reportSystemEvent(db, {
      service: "worker",
      code: "worker_job_failed",
      subject,
      detail: { latest: true },
      error: new Error("newer"),
    });
    await flushSystemEvents(db);
    await expect(restoreSystemEvents(db)).rejects.toThrow("ack unavailable");
    entries.push(
      JSON.stringify({ ...JSON.parse(entries[0]!), id: crypto.randomUUID(), occurrences: 3 }),
    );
    await Promise.all([restoreSystemEvents(db), restoreSystemEvents(db)]);
    expect(entries).toHaveLength(0);
    const [event] =
      await db`SELECT occurrences::int, detail, message, first_seen_at FROM public.system_events WHERE subject = ${subject}`;
    expect(event.occurrences).toBe(1 + count * 2 + 3);
    expect(event.detail).toEqual({ latest: true });
    expect(event.message).toBe("newer");
    expect(new Date(event.first_seen_at).toISOString()).toBe("2026-02-01T00:00:00.000Z");
  },
);

test("symptom: a service that stopped during a database outage lost its system events", async () => {
  const lost = async () => {
    throw Object.assign(new Error("closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
  };
  const offline = Object.assign(lost, { json: (value: unknown) => value }) as unknown as SQL;
  const spools = [offline, fx.infra.workerDb].map((db) => {
    const spool = createSystemEventSpool(fx.infra.redisUrl, "stg_visibility_spool");
    useSystemEventSpool(db, spool);
    return spool;
  });
  try {
    for (const subject of ["key-a", "key-a", "key-b"]) {
      reportSystemEvent(offline, { service: "gateway", code: "heartbeat_failed", subject });
      await flushSystemEvents(offline);
    }
    expect((await read("/system-events")).total).toBe(0);
    await restoreSystemEvents(fx.infra.workerDb);
    await restoreSystemEvents(fx.infra.workerDb);
    const { items } = await read("/system-events");
    expect(items.map((event: Json) => [event.subject, event.occurrences]).sort()).toEqual([
      ["key-a", 2],
      ["key-b", 1],
    ]);
  } finally {
    for (const spool of spools) spool.close();
  }
});

test("events reported while PostgreSQL is down are stored once it is back", async () => {
  let down = true;
  const target = fx.infra.consoleDb;
  const db = new Proxy(target, {
    apply(fn, self, args) {
      if (down)
        return Promise.reject(
          Object.assign(new Error("closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" }),
        );
      return Reflect.apply(fn, self, args);
    },
  }) as SQL;
  const report = () => reportSystemEvent(db, { service: "console-api", code: "readyz_db_error" });
  report();
  await flushSystemEvents(db);
  report();
  expect((await read("/system-events")).total).toBe(0);
  down = false;
  await flushSystemEvents(db);
  expect((await read("/system-events")).items).toMatchObject([
    { code: "readyz_db_error", occurrences: 2 },
  ]);
});

test("old events are deleted: 30 days after resolution, or 90 days after they last happened", async () => {
  await fx.db`
    INSERT INTO public.system_events (service, code, subject, last_seen_at, resolved_at)
    VALUES
      ('worker', 'worker_job_failed', 'resolved-31', now() - interval '40 days', now() - interval '31 days'),
      ('worker', 'worker_job_failed', 'resolved-29', now() - interval '40 days', now() - interval '29 days'),
      ('worker', 'worker_job_failed', 'open-91', now() - interval '91 days', NULL),
      ('worker', 'worker_job_failed', 'open-89', now() - interval '89 days', NULL)
  `;
  await deleteExpiredSystemEvents(fx.infra.workerDb);
  const { items } = await read("/system-events");
  expect(items.map((event: Json) => event.subject).sort()).toEqual(["open-89", "resolved-29"]);
});
