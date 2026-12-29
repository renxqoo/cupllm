import { afterEach, describe, expect, test } from "bun:test";
import type { SettlementBatcher, SettlementItem } from "@gateway/billing";
import type { FastUpstreamResult } from "@gateway/contracts";
import { compileRatingPlan, type RateCard } from "@gateway/kernel";
import { proxyInferenceRequest } from "../proxy.ts";
import { buildServiceIndex, serviceRoutes } from "../services/catalog.ts";
import { readServiceTarget } from "../services/call.ts";
import type { CatalogModel, CatalogModelRoute, GatewaySnapshot } from "../snapshot.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

type Endpoint = { method: "GET" | "POST"; path: string; retry_safe?: boolean };
type Options = {
  endpoints?: Endpoint[];
  second?: (request: Request) => Response | Promise<Response>;
  card?: Partial<RateCard> | null;
  supplier?: Partial<RateCard>;
  doubleBackupPrice?: boolean;
  upstream?: () => Response;
  fastUpstream?: () => FastUpstreamResult;
  auth?: { scheme: "header"; header_name: string } | { scheme: "query"; param_name: string };
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const price = 50_000n;
const search: Endpoint = { method: "POST", path: "/search" };

function serve(reply: (request: Request) => Response | Promise<Response>) {
  const seen: { method: string; url: URL; headers: Headers; body: string }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      seen.push({
        method: request.method,
        url: new URL(request.url),
        headers: request.headers,
        body: await request.clone().text(),
      });
      return reply(request);
    },
  });
  cleanups.push(() => void server.stop(true));
  return { seen, url: `http://127.0.0.1:${server.port}/base` };
}

function setup(
  reply: (request: Request) => Response | Promise<Response>,
  {
    endpoints = [search],
    second,
    card = {},
    auth,
    doubleBackupPrice,
    supplier,
    upstream,
    fastUpstream,
  }: Options = {},
) {
  const first = serve(reply);
  const backup = second && serve(second);
  const settled: SettlementItem[] = [];
  const batcher: SettlementBatcher = {
    submit: async (item) => {
      settled.push(item);
      await fixture.quotaGuard.releaseHold(item.organizationId, item.requestId);
      return {
        requestId: item.requestId,
        chargeId: "01960000-0000-7000-8000-000000000099",
        organizationId: item.organizationId,
        status: "COMMITTED",
        subDeductedAtoms: 0n,
        grantDeductedAtoms: 0n,
        cashDeductedAtoms: item.customerCostAtoms,
      };
    },
    databaseReady: async () => true,
    checkpoint: async () => true,
    drain: async () => undefined,
  };
  const fixture = makeGatewayUnitFixture({
    preset: "http_api",
    batcher,
    upstreamBaseUrl: first.url,
    ...(backup ? { secondUpstreamBaseUrl: backup.url } : {}),
  });
  cleanups.push(fixture.close);

  const rows = endpoints.map((endpoint, index) => ({
    model_id: `01960000-0000-7000-8000-00000000010${index}`,
    service_id: "service",
    slug: "web-data",
    retry_safe: false,
    ...endpoint,
  }));
  const models: CatalogModel[] = rows.map(({ model_id, method, path }) => ({
    ...fixture.model,
    id: model_id,
    publicId: `service:web-data:${method} ${path}`,
    allowedOperations: ["services"],
  }));
  const modelsById = new Map(models.map((model) => [model.id, model]));
  const templates = fixture.snapshot.routesByModelId.get(fixture.model.id)!;
  const routes = new Map<string, CatalogModelRoute[]>();
  const channels = templates.map(({ channelId, priority, weight }) => ({
    service_id: "service",
    channel_id: channelId,
    priority,
    weight,
  }));
  for (const row of serviceRoutes({ endpoints: rows, channels })) {
    const template = templates.find(({ channelId }) => channelId === row.channel_id)!;
    const { provider } = template.channel.resolvedProvider;
    const channel = auth
      ? {
          ...template.channel,
          resolvedProvider: {
            ...template.channel.resolvedProvider,
            provider: { ...provider, config: { ...provider.config, auth } },
          },
        }
      : template.channel;
    const route: CatalogModelRoute = {
      ...template,
      id: row.id,
      modelId: row.model_id,
      operations: ["services"],
      channel,
    };
    routes.set(row.model_id, [...(routes.get(row.model_id) ?? []), route]);
  }
  const snapshot: GatewaySnapshot = {
    ...fixture.snapshot,
    modelsById,
    servicesBySlug: buildServiceIndex(rows, modelsById),
    routesByModelId: routes,
    pricingPlan: compileRatingPlan({
      rateCards: card
        ? models.flatMap((model, index): RateCard[] => [
            {
              id: `01960000-0000-7000-8000-00000000020${index}`,
              side: "CUSTOMER",
              currency: "USD",
              basis: "REQUEST_COMPLETION",
              model: model.publicId,
              operation: "*",
              rates: { requests: { numerator: String(price), denominator: "1" } },
              ceilings: { requests: "1" },
              ...card,
            },
            ...(supplier
              ? [
                  {
                    id: `supplier-${index}`,
                    side: "SUPPLIER" as const,
                    currency: "USD",
                    basis: "PROVIDER_USAGE" as const,
                    model: model.publicId,
                    operation: "*" as const,
                    rates: {},
                    ceilings: {},
                    ...supplier,
                  },
                ]
              : []),
          ])
        : [],
      modifiers: doubleBackupPrice
        ? [
            {
              id: "backup-price",
              layer: "PRODUCT",
              kind: "MULTIPLIER",
              stacking: "MULTIPLY",
              priority: 1,
              enabled: true,
              match: { side: "CUSTOMER", channel_id: channels[1]!.channel_id },
              multiplier: { numerator: "2", denominator: "1" },
            },
          ]
        : [],
      currencyDecimals: fixture.snapshot.currencyDecimals,
    }),
  };
  const deps = {
    ...fixture.deps,
    snapshotStore: { ...fixture.deps.snapshotStore, get: () => snapshot },
    transport: fastUpstream
      ? {
          ...fixture.deps.transport,
          tryPrepareDispatchSync: () => null,
          fetchFast: async () => fastUpstream(),
        }
      : upstream
        ? {
            ...fixture.deps.transport,
            tryPrepareDispatchSync: () => null,
            fetchFast: async () => ({ fast: false as const, response: upstream() }),
          }
        : fixture.deps.transport,
  };
  const call = (path: string, init: RequestInit = { method: "POST", body: "{}" }) => {
    const url = `http://gw.local/v1/services${path}`;
    const headers = new Headers(init.headers);
    if (!headers.has("x-api-key") && !url.includes("key="))
      headers.set("authorization", `Bearer ${TEST_RAW_KEY}`);
    return proxyInferenceRequest({
      deps,
      operation: "services",
      service: readServiceTarget(url),
      request: new Request(url, { ...init, headers }),
    });
  };
  const holds = async () =>
    (await fixture.quotaGuard.inspectOrgState(fixture.apiKeyRecord.organizationId))?.holdsCount;
  const charges = () => settled.map((item) => item.customerCostAtoms);
  return {
    seen: first.seen,
    backup: backup?.seen ?? [],
    settled,
    charges,
    call,
    holds,
    lifecycle: deps.lifecycle,
  };
}

const ok = () => Response.json({ results: [1, 2, 3] });

test("a call reaches the defined upstream path unchanged and costs one call", async () => {
  const { seen, settled, charges, call, holds } = setup(ok);
  const body = '{ "q": "cup",  "n": 12345678901234567890 }';
  const response = await call("/web-data/search?lang=zh&lang=en", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "k-1" },
    body,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ results: [1, 2, 3] });
  expect(seen).toHaveLength(1);
  expect(seen[0]!.method).toBe("POST");
  expect(seen[0]!.url.pathname + seen[0]!.url.search).toBe("/base/search?lang=zh&lang=en");
  expect(seen[0]!.body).toBe(body);
  expect(seen[0]!.headers.get("idempotency-key")).toBe("k-1");
  expect(charges()).toEqual([price]);
  expect(settled[0]).toMatchObject({ operation: "services", inputTokens: 0n, outputTokens: 0n });
  expect(await holds()).toBe(0);
});

describe("credentials", () => {
  test("the upstream gets the channel key and never the client's credentials", async () => {
    const { seen, call } = setup(ok);
    const headers = {
      "x-api-key": TEST_RAW_KEY,
      cookie: "session=1",
      "x-forwarded-for": "9.9.9.9",
    };
    expect((await call("/web-data/search", { method: "POST", headers })).status).toBe(200);
    const sent = JSON.stringify([...seen[0]!.headers]);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer sk-up-secret");
    expect(sent).not.toContain(TEST_RAW_KEY);
    expect(sent).not.toContain("session=1");
    expect(sent).not.toContain("9.9.9.9");
  });

  test("a gateway key sent in the query is removed and other parameters stay", async () => {
    const { seen, call } = setup(ok);
    const response = await call(`/web-data/search?q=a%20b&key=${TEST_RAW_KEY}`);
    expect(response.status).toBe(200);
    expect(seen[0]!.url.searchParams.get("q")).toBe("a b");
    expect(seen[0]!.url.href).not.toContain(TEST_RAW_KEY);
  });

  test("a channel can send its key in a named header or query parameter", async () => {
    const header = setup(ok, { auth: { scheme: "header", header_name: "X-Token" } });
    await header.call("/web-data/search");
    expect(header.seen[0]!.headers.get("x-token")).toBe("sk-up-secret");
    expect(header.seen[0]!.headers.get("authorization")).toBeNull();

    const query = setup(ok, { auth: { scheme: "query", param_name: "token" } });
    await query.call("/web-data/search?token=mine");
    expect(query.seen[0]!.url.searchParams.getAll("token")).toEqual(["sk-up-secret"]);
  });
});

describe("routing", () => {
  const endpoints: Endpoint[] = [
    { method: "GET", path: "/company/{id}" },
    { method: "GET", path: "/company/list" },
  ];

  test("a fixed path wins over a parameter", async () => {
    const { settled, call } = setup(ok, { endpoints });
    for (const path of ["list", "42"])
      expect((await call(`/web-data/company/${path}`, { method: "GET" })).status).toBe(200);
    expect(settled.map((item) => item.modelId.at(-1))).toEqual(["1", "0"]);
  });

  test.each([
    ["an undefined path", "/web-data/other", "GET"],
    ["an undefined method", "/web-data/company/42", "POST"],
    ["an unknown service", "/nope/company/42", "GET"],
    ["a longer path", "/web-data/company/42/secret", "GET"],
    ["an encoded slash", "/web-data/company/42%2Fsecret", "GET"],
    ["an encoded backslash", "/web-data/company/42%5Csecret", "GET"],
    ["a broken escape", "/web-data/company/%zz", "GET"],
    ["an empty parameter", "/web-data/company/", "GET"],
  ])("%s is refused before the upstream", async (_name, path, method) => {
    const { seen, call } = setup(ok, { endpoints });
    const response = await call(path, { method });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "service_endpoint_not_found" } });
    expect(seen).toHaveLength(0);
  });
});

describe("price", () => {
  test.each([
    ["no price", null],
    [
      "only a token price",
      {
        basis: "PROVIDER_USAGE" as const,
        rates: { input_tokens: { numerator: "1", denominator: "1" } },
        ceilings: { input_tokens: "1000" },
      },
    ],
    [
      "only a formula shared by every model",
      {
        model: "*",
        basis: "PROVIDER_USAGE" as const,
        rates: {},
        ceilings: {},
        max_charge_atoms: "1000000000",
        formula: { version: 1 as const, mode: "expression" as const, expr: "input_tokens * 0.001" },
      },
    ],
  ])("an endpoint with %s is refused before the upstream", async (_name, card) => {
    const { seen, settled, call, holds } = setup(ok, { card });
    const response = await call("/web-data/search");
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "service_not_priced" } });
    expect(seen).toHaveLength(0);
    expect(settled).toHaveLength(0);
    expect(await holds()).toBe(0);
  });

  test("a formula can charge for each returned item", async () => {
    const { charges, call } = setup(ok, {
      card: {
        basis: "PROVIDER_USAGE",
        rates: {},
        ceilings: {},
        max_charge_atoms: "1000000000",
        formula: {
          version: 1,
          mode: "expression",
          expr: "0.001 * custom.items",
          reserve_expr: "0.1",
          custom_extractors: [
            { name: "items", source: "response", path: "results.length", ceiling: "100" },
          ],
        },
      },
    });
    expect((await call("/web-data/search")).status).toBe(200);
    expect(charges()).toEqual([3_000_000n]);
  });
});

describe("failures", () => {
  test("an upstream client error is relayed and free", async () => {
    const { charges, call, holds } = setup(() => Response.json({ why: "bad" }, { status: 400 }));
    const response = await call("/web-data/search");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ why: "bad" });
    expect(charges()).toEqual([]);
    expect(await holds()).toBe(0);
  });

  test("a redirect is neither followed nor shown to the client", async () => {
    const location = "http://internal.example/secret";
    const { seen, charges, call } = setup(
      () => new Response(null, { status: 302, headers: { location } }),
    );
    const response = await call("/web-data/search");
    expect(response.status).toBe(502);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).not.toContain("internal.example");
    expect(seen).toHaveLength(1);
    expect(charges()).toEqual([]);
  });

  const broken = () => new Response("down", { status: 500 });

  test("a write that may have run is not repeated on another channel", async () => {
    const { seen, backup, charges, call, holds } = setup(broken, { second: ok });
    expect((await call("/web-data/search")).status).toBe(503);
    expect(seen).toHaveLength(1);
    expect(backup).toHaveLength(0);
    expect(charges()).toEqual([]);
    expect(await holds()).toBe(0);
  });

  test.each([
    ["a read", { method: "GET" as const, path: "/search" }],
    ["a write marked safe to retry", { ...search, retry_safe: true }],
  ])("%s moves to the next channel and is charged once", async (_name, endpoint) => {
    const { seen, backup, charges, call } = setup(broken, { endpoints: [endpoint], second: ok });
    expect((await call("/web-data/search", { method: endpoint.method })).status).toBe(200);
    expect([seen.length, backup.length]).toEqual([1, 1]);
    expect(charges()).toEqual([price]);
  });
});

describe("streamed answers", () => {
  const file = (body: ReadableStream<Uint8Array>) =>
    new Response(body, {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": 'attachment; filename="a.pdf"',
      },
    });

  test("a file arrives intact and is charged once it is complete", async () => {
    const chunk = new Uint8Array(200_000).fill(7);
    const { charges, call, holds } = setup(() =>
      file(
        new ReadableStream({
          async start(controller) {
            for (let i = 0; i < 5; i++) {
              controller.enqueue(chunk);
              await Bun.sleep(1);
            }
            controller.close();
          },
        }),
      ),
    );
    const response = await call("/web-data/search");
    expect(response.headers.get("content-disposition")).toContain("a.pdf");
    expect(charges()).toEqual([]);
    const bytes = await response.bytes();
    expect(bytes.byteLength).toBe(1_000_000);
    expect(bytes.every((byte) => byte === 7)).toBe(true);
    expect(charges()).toEqual([price]);
    expect(await holds()).toBe(0);
  });

  const endless = () =>
    file(
      new ReadableStream({
        async pull(controller) {
          controller.enqueue(new Uint8Array(1000));
          await Bun.sleep(5);
        },
      }),
    );

  test("a client that leaves early still pays for the call", async () => {
    const { charges, call, holds } = setup(endless);
    const reader = (await call("/web-data/search")).body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    expect(charges()).toEqual([price]);
    expect(await holds()).toBe(0);
  });

  test.each([
    { name: "after part of it arrived is charged", part: "partial", expected: [price] },
    { name: "before any of it arrived is free", part: "", expected: [] },
  ])("symptom: an answer the upstream breaks off $name", async ({ part, expected }) => {
    const { charges, call, holds } = setup(ok, {
      upstream: () =>
        file(
          new ReadableStream({
            async pull(controller) {
              if (part && !sent) {
                sent = true;
                controller.enqueue(new TextEncoder().encode(part));
                return;
              }
              await Bun.sleep(20);
              controller.error(new Error("connection reset"));
            },
          }),
        ),
    });
    let sent = false;
    const response = await call("/web-data/search");
    expect(response.status).toBe(200);
    await expect(response.bytes()).rejects.toThrow();
    expect(charges()).toEqual([...expected]);
    expect(await holds()).toBe(0);
  });
});

test.each([4_999_999_999n, 5_000_000_000n, 5_000_000_001n, 7_000_000_000n])(
  "property: service retry at twice %s atoms must fit the available balance before dispatch",
  async (amount) => {
    const { call, seen, backup, charges, holds } = setup(
      () => new Response("down", { status: 500 }),
      {
        endpoints: [{ method: "GET", path: "/search" }],
        second: ok,
        doubleBackupPrice: true,
        card: { rates: { requests: { numerator: String(amount), denominator: "1" } } },
      },
    );
    const response = await call("/web-data/search", { method: "GET" });
    const affordable = amount * 2n <= 10_000_000_000n;
    expect(seen).toHaveLength(1);
    expect(response.status).toBe(affordable ? 200 : 402);
    if (!affordable)
      expect(await response.json()).toMatchObject({ error: { code: "insufficient_balance" } });
    expect(backup).toHaveLength(affordable ? 1 : 0);
    expect(charges()).toEqual(affordable ? [2n * amount] : []);
    expect(await holds()).toBe(0);
  },
);

test.each([1, 3, 9])(
  "property: a cost-plus service charges for the supplier's %i results",
  async (count) => {
    const { call, settled, holds } = setup(
      () => Response.json({ results: Array(count).fill("x") }),
      {
        card: {
          basis: "PROVIDER_USAGE",
          rates: {},
          ceilings: {},
          max_charge_atoms: "1000000000",
          formula: { version: 1, mode: "cost_plus", expr: "supplier_cost * 1.2" },
        },
        supplier: {
          max_charge_atoms: "1000000000",
          formula: {
            version: 1,
            mode: "expression",
            expr: "custom.items * 0.001",
            reserve_expr: "0.1",
            custom_extractors: [
              { name: "items", source: "response", path: "results.length", ceiling: "100" },
            ],
          },
        },
      },
    );
    const response = await call("/web-data/search");
    expect(response.status, await response.text()).toBe(200);
    expect(
      settled.map(({ customerCostAtoms, supplierCostAtoms }) => [
        customerCostAtoms,
        supplierCostAtoms,
      ]),
    ).toEqual([[BigInt(count) * 1_200_000n, BigInt(count) * 1_000_000n]]);
    expect(await holds()).toBe(0);
  },
);

test.each([1, 2, 5])(
  "property: client abort after HTTP 200 does not erase a JSON charge for %i results",
  async (count) => {
    const client = new AbortController();
    const { call, charges, holds } = setup(ok, {
      upstream: () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                controller.enqueue(Buffer.from('{"results":'));
                client.abort();
                controller.enqueue(Buffer.from(JSON.stringify(Array(count).fill(0)) + "}"));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "content-type": "application/json" } },
        ),
      card: {
        basis: "PROVIDER_USAGE",
        rates: {},
        ceilings: {},
        max_charge_atoms: "1000000000",
        formula: {
          version: 1,
          mode: "expression",
          expr: "0.001 * custom.items",
          reserve_expr: "0.1",
          custom_extractors: [
            { name: "items", source: "response", path: "results.length", ceiling: "100" },
          ],
        },
      },
    });
    await call("/web-data/search", { method: "POST", signal: client.signal });
    expect(client.signal.aborted).toBe(true);
    expect(charges()).toEqual([BigInt(count) * 1_000_000n]);
    expect(await holds()).toBe(0);
  },
);

test.each(["client", "drain"])(
  "property: %s abort while a service file is buffered settles without another pull",
  async (reason) => {
    const client = new AbortController();
    const ready = Promise.withResolvers<void>();
    const { call, charges, holds, lifecycle } = setup(ok, {
      upstream: () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                controller.enqueue(Buffer.from("chunk"));
                ready.resolve();
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "content-type": "application/pdf" } },
        ),
    });
    const response = await call("/web-data/search", { method: "POST", signal: client.signal });
    const reader = response.body!.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
      await ready.promise;
      if (reason === "client") client.abort();
      expect(await lifecycle.drain(reason === "client" ? 300 : 0, 300)).toBe(true);
      expect(charges()).toEqual([price]);
      expect(await holds()).toBe(0);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  },
);

test.each([
  [2, 3],
  [8, 1],
  [9, 1],
])(
  "property: cost-plus reserves and bills %i supplier units separately from %i customer units",
  async (supplierUnits, customerUnits) => {
    const metric = (path: string) => ({
      name: "units",
      source: "request" as const,
      path,
      ceiling: "10",
    });
    const { call, seen, settled, holds } = setup(ok, {
      card: {
        basis: "PROVIDER_USAGE",
        rates: {},
        ceilings: {},
        formula: {
          version: 1,
          mode: "cost_plus",
          expr: "supplier_cost * 1.2 + custom.units * 0.1",
          custom_extractors: [metric("customerUnits")],
        },
      },
      supplier: {
        formula: {
          version: 1,
          mode: "expression",
          expr: "custom.units",
          custom_extractors: [metric("supplierUnits")],
        },
      },
    });
    const response = await call("/web-data/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ customerUnits, supplierUnits }),
    });
    const expected = BigInt(supplierUnits) * 1_200_000_000n + BigInt(customerUnits) * 100_000_000n;
    const affordable = expected <= 10_000_000_000n;
    expect(response.status, await response.text()).toBe(affordable ? 200 : 402);
    expect(seen).toHaveLength(affordable ? 1 : 0);
    expect(settled.map((item) => item.customerCostAtoms)).toEqual(affordable ? [expected] : []);
    expect(await holds()).toBe(0);
  },
);

test("symptom: non-ASCII relayed headers or content-type on service response crash after settlement", async () => {
  const { call, charges, holds } = setup(ok, {
    fastUpstream: () => ({
      fast: true,
      status: 200,
      contentType: 'application/json; name="测试"',
      headers: {
        "content-type": 'application/json; name="测试"',
        "content-disposition": 'attachment; filename="报告.pdf"',
        "x-vendor-note": "中文备注",
        etag: '"v1"',
      },
      body: new TextEncoder().encode('{"results":[1]}'),
    }),
  });
  const response = await call("/web-data/search");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("content-disposition")).toBeNull();
  expect(response.headers.get("etag")).toBe('"v1"');
  expect(await response.json()).toEqual({ results: [1] });
  expect(charges()).toEqual([price]);
  expect(await holds()).toBe(0);
});
