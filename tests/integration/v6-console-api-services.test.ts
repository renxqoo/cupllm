import { afterAll, beforeAll, expect, test } from "bun:test";
import type {
  ApiServiceEndpointView,
  ApiServiceView,
  CustomerApiServiceView,
} from "@gateway/contracts/console-types";
import {
  expectJson,
  extractCookie,
  rat,
  startConsoleGatewayHarness,
  type ConsoleGatewayHarness,
} from "./v6-console-test-harness.ts";

let h!: ConsoleGatewayHarness;
let upstream: ReturnType<typeof Bun.serve>;
let received: { method: string; path: string; token: string | null; body: string }[] = [];
let channelId = "";
let apiKey = "";
let customerCookie = "";
let organizationId = "";

const post = async <T>(path: string, body: unknown, status = 201) =>
  expectJson<T>(await h.adminReq("POST", path, body), status);
const refused = async (response: Response, status: number, code: string) => {
  const { error } = await expectJson<{ error: { code: string } }>(response, status);
  expect(error.code).toBe(code);
};
const listServices = async () =>
  (
    await expectJson<{ items: ApiServiceView[] }>(
      await h.adminReq("GET", "/admin/v1/services"),
      200,
    )
  ).items;
const createService = async (
  slug: string,
  channels: { channel_id: string; weight?: number }[] = [],
) =>
  (await post<{ service: ApiServiceView }>("/admin/v1/services", { slug, name: slug, channels }))
    .service;
const addEndpoint = async (serviceId: string, body: Record<string, unknown>) =>
  (
    await post<{ endpoint: ApiServiceEndpointView }>(
      `/admin/v1/services/${serviceId}/endpoints`,
      body,
    )
  ).endpoint;
const perCall = (modelId: string, atoms: string) => ({
  model_id: modelId,
  side: "CUSTOMER",
  currency: "USD",
  basis: "REQUEST_COMPLETION",
  rates: { requests: rat(atoms) },
  ceilings: { requests: "1" },
});
const tryOut = async (body: Record<string, unknown>) => {
  await h.gateway.deps.snapshotStore.reload();
  return h.adminReq("POST", "/admin/v1/playground/services", { api_key: apiKey, ...body });
};

beforeAll(async () => {
  h = await startConsoleGatewayHarness({
    prefix: "/tmp/stg-v6-svc-",
    pgUser: "stg_svc_pg",
    dbName: "stg_svc_test",
    redisPrefix: "stg_svc",
  });
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      received.push({
        method: request.method,
        path: pathname + search,
        token: request.headers.get("x-token"),
        body: await request.text(),
      });
      return Response.json({ results: ["a", "b"] });
    },
  });
  const { channel } = await post<{ channel: { id: string } }>("/admin/v1/channels", {
    name: "search upstream",
    provider_preset: "http_api",
    base_url: `http://127.0.0.1:${upstream.port}/v2`,
    routing_policy: { auth: { scheme: "header", header_name: "X-Token" } },
  });
  channelId = channel.id;
  await post(`/admin/v1/channels/${channelId}/keys`, { label: "main", secret: "up-secret" });

  const registered = await h.clientReq("POST", "/api/v1/auth/register", undefined, {
    email: "services@example.com",
    password: "ServicesPassword123!",
    name: "Services",
    settlement_currency: "USD",
  });
  const cookie = extractCookie(registered, "stg_client_session");
  const { organization } = await expectJson<{ organization: { id: string } }>(registered, 201);
  await expectJson(
    await h.adminReq("POST", `/admin/v1/orgs/${organization.id}/wallet/grant`, {
      amount_atoms: "1000000000",
      reason: "test",
      idempotency_key: "services-grant",
    }),
    200,
  );
  const key = await expectJson<{ secret_key: string }>(
    await h.clientReq("POST", `/api/v1/orgs/${organization.id}/api-keys`, cookie, { name: "k" }),
    201,
  );
  apiKey = key.secret_key;
  customerCookie = cookie;
  organizationId = organization.id;
}, 60_000);

afterAll(async () => {
  upstream?.stop(true);
  await h?.stop();
});

test("an operator defines, prices and tries a service without a release", async () => {
  received = [];
  const service = await createService("web-data", [{ channel_id: channelId }]);
  const endpoint = await addEndpoint(service.id, { method: "POST", path: "/search/{lang}" });
  const call = {
    service: "web-data",
    method: "POST",
    path: "/search/zh",
    query: "limit=2",
    body: '{"q":"cup"}',
  };
  await refused(await tryOut(call), 422, "service_not_priced");
  expect(received).toEqual([]);

  await post("/admin/v1/pricing/versions", perCall(endpoint.model_id, "2500000"));
  const response = await tryOut(call);
  expect(await expectJson(response, 200)).toEqual({ results: ["a", "b"] });
  expect(response.headers.get("x-gateway-cost-decimal")).toBe("0.002500000");
  expect(received).toEqual([
    { method: "POST", path: "/v2/search/zh?limit=2", token: "up-secret", body: '{"q":"cup"}' },
  ]);

  const [listed] = await listServices();
  expect(listed).toMatchObject({
    slug: "web-data",
    channels: [{ channel_id: channelId }],
    endpoints: [
      {
        public_id: "service:web-data:POST /search/{lang}",
        prices: [{ currency: "USD", per_call: "0.0025", formula: null }],
      },
    ],
  });
});

test("editing keeps the fields that were not sent, and disabling stops calls", async () => {
  const service = await createService("edited", [{ channel_id: channelId }]);
  const endpoint = await addEndpoint(service.id, {
    method: "GET",
    path: "/list",
    description: "All items",
    default_rpm_limit: 5,
  });
  await post("/admin/v1/pricing/versions", perCall(endpoint.model_id, "1"));
  const path = `/admin/v1/services/${service.id}/endpoints/${endpoint.model_id}`;
  const patched = await expectJson<{ endpoint: ApiServiceEndpointView }>(
    await h.adminReq("PATCH", path, { retry_safe: true }),
    200,
  );
  expect(patched.endpoint).toMatchObject({
    description: "All items",
    default_rpm_limit: 5,
    retry_safe: true,
    enabled: true,
  });
  const cleared = await expectJson<{ endpoint: ApiServiceEndpointView }>(
    await h.adminReq("PATCH", path, { default_rpm_limit: null }),
    200,
  );
  expect(cleared.endpoint.default_rpm_limit).toBeNull();

  const call = { service: "edited", method: "GET", path: "/list" };
  expect((await tryOut(call)).status).toBe(200);
  const renamed = await expectJson<{ service: ApiServiceView }>(
    await h.adminReq("PATCH", `/admin/v1/services/${service.id}`, { enabled: false }),
    200,
  );
  expect(renamed.service).toMatchObject({ name: "edited", channels: [{ channel_id: channelId }] });
  await refused(await tryOut(call), 404, "service_endpoint_not_found");
});

test("definitions that could not work are refused", async () => {
  const service = await createService("refusals");
  const endpoints = `/admin/v1/services/${service.id}/endpoints`;
  const endpoint = await addEndpoint(service.id, { method: "GET", path: "/company/{id}" });
  await refused(
    await h.adminReq("POST", endpoints, { method: "GET", path: "/company/{name}" }),
    409,
    "service_endpoint_exists",
  );
  expect((await addEndpoint(service.id, { method: "GET", path: "/company/list" })).path).toBe(
    "/company/list",
  );
  for (const path of ["/a/../b", "/a//b", "no-slash", "/a?b=1", "/a%2fb"])
    await refused(
      await h.adminReq("POST", endpoints, { method: "GET", path }),
      400,
      "validation_error",
    );
  await refused(
    await h.adminReq("POST", "/admin/v1/services", { slug: "refusals", name: "again" }),
    409,
    "conflict",
  );
  await refused(
    await h.adminReq("PATCH", `/admin/v1/services/${service.id}`, {
      name: "changed",
      channels: [{ channel_id: h.channelId }],
    }),
    422,
    "service_channel_invalid",
  );
  expect((await listServices()).find((item) => item.id === service.id)?.name).toBe("refusals");
  await refused(
    await h.adminReq("POST", "/admin/v1/pricing/versions", {
      model_id: endpoint.model_id,
      side: "CUSTOMER",
      currency: "USD",
      rates: { input_tokens: rat("1") },
      ceilings: { input_tokens: "1" },
    }),
    422,
    "service_price_unsupported",
  );
  await refused(
    await tryOut({ service: "refusals", method: "GET", path: "/../../models" }),
    400,
    "invalid_playground_path",
  );
});

test("service endpoints cannot be managed or used as models", async () => {
  const service = await createService("not-models", [{ channel_id: channelId }]);
  const endpoint = await addEndpoint(service.id, { method: "GET", path: "/x" });
  await refused(
    await h.adminReq("DELETE", `/admin/v1/models/${endpoint.model_id}`),
    404,
    "model_not_found",
  );
  await refused(
    await h.adminReq("POST", "/admin/v1/routes", {
      model_id: endpoint.model_id,
      channel_id: h.channelId,
      upstream_model_id: "x",
    }),
    422,
    "service_endpoint_not_routable",
  );
  const market = await expectJson<{ items: { public_id: string }[] }>(
    await h.clientReq("GET", "/api/v1/models"),
    200,
  );
  expect(market.items.map((item) => item.public_id)).toEqual(["boot-model"]);
});

test("deleting a service removes its endpoints and stops calls", async () => {
  const service = await createService("removed", [{ channel_id: channelId }]);
  const first = await addEndpoint(service.id, { method: "GET", path: "/one" });
  const second = await addEndpoint(service.id, { method: "GET", path: "/two" });
  await post("/admin/v1/pricing/versions", perCall(second.model_id, "1"));
  expect((await tryOut({ service: "removed", method: "GET", path: "/two" })).status).toBe(200);
  await expectJson(
    await h.adminReq("DELETE", `/admin/v1/services/${service.id}/endpoints/${first.model_id}`),
    200,
  );
  const left = (await listServices()).find((item) => item.id === service.id);
  expect(left?.endpoints.map((item) => item.path)).toEqual(["/two"]);
  await expectJson(await h.adminReq("DELETE", `/admin/v1/services/${service.id}`), 200);
  expect((await listServices()).some((item) => item.id === service.id)).toBe(false);
  await refused(
    await tryOut({ service: "removed", method: "GET", path: "/two" }),
    404,
    "service_endpoint_not_found",
  );
  const audit = await h.db<{ action: string }[]>`
    SELECT action FROM public.admin_audit_logs WHERE target_id = ${service.id} ORDER BY created_at
  `;
  expect(audit.map((row) => row.action)).toEqual(["service.create", "service.delete"]);
});

test("customers see only callable endpoints, without upstream details, and try them with their own key", async () => {
  const service = await createService("customer", [{ channel_id: channelId }]);
  const priced = await addEndpoint(service.id, { method: "GET", path: "/priced" });
  const disabled = await addEndpoint(service.id, {
    method: "GET",
    path: "/disabled",
    enabled: false,
  });
  await addEndpoint(service.id, { method: "GET", path: "/unpriced" });
  for (const { model_id } of [priced, disabled])
    await post("/admin/v1/pricing/versions", perCall(model_id, "2500000"));
  const unbound = await createService("unbound");
  const orphan = await addEndpoint(unbound.id, { method: "GET", path: "/x" });
  await post("/admin/v1/pricing/versions", perCall(orphan.model_id, "1"));

  const listed = async () =>
    (
      await expectJson<{ items: CustomerApiServiceView[] }>(
        await h.clientReq("GET", "/api/v1/services", customerCookie),
        200,
      )
    ).items;
  const visible = await listed();
  expect(visible.some((item) => item.slug === "unbound")).toBe(false);
  expect(visible.find((item) => item.slug === "customer")).toEqual({
    slug: "customer",
    name: "customer",
    description: "",
    endpoints: [
      {
        model_id: priced.model_id,
        public_id: "service:customer:GET /priced",
        method: "GET",
        path: "/priced",
        description: "",
        default_rpm_limit: null,
        prices: [{ currency: "USD", per_call: "0.0025", formula: null, unit_label: null }],
      },
    ],
  });
  expect((await h.clientReq("GET", "/api/v1/services")).status).toBe(401);

  await h.gateway.deps.snapshotStore.reload();
  const tryAsCustomer = (api_key: string) =>
    h.clientReq("POST", `/api/v1/orgs/${organizationId}/playground/services`, customerCookie, {
      api_key,
      service: "customer",
      method: "GET",
      path: "/priced",
    });
  received = [];
  await refused(await tryAsCustomer("sk_of_someone_else"), 403, "invalid_api_key");
  expect(received).toEqual([]);
  expect(await expectJson(await tryAsCustomer(apiKey), 200)).toEqual({ results: ["a", "b"] });
  expect(received).toHaveLength(1);

  await expectJson(
    await h.adminReq("PATCH", `/admin/v1/services/${service.id}`, { enabled: false }),
    200,
  );
  expect((await listed()).some((item) => item.slug === "customer")).toBe(false);
});

test.each(["GET", "POST"])(
  "property: bulk onboarding cannot attach a model route to a %s service endpoint",
  async (method) => {
    const service = await createService(`bulk-${method.toLowerCase()}`, [
      { channel_id: channelId },
    ]);
    const endpoint = await addEndpoint(service.id, { method, path: "/lookup" });
    const apply = (public_id: string) =>
      h.adminReq("POST", "/admin/v1/models/onboarding/apply", {
        channel_id: h.channelId,
        items: [{ public_id, upstream_model_id: "ordinary" }],
      });
    await expectJson(await apply("boot-model"), 200);
    await refused(await apply(endpoint.public_id), 422, "service_endpoint_not_routable");
    const routes =
      await h.db`SELECT id FROM public.model_routes WHERE model_id = ${endpoint.model_id}::uuid`;
    expect(routes).toHaveLength(0);
  },
);

test.each([
  [false, 100],
  [true, 0],
  [true, 1],
] as const)(
  "property: service visibility follows enabled=%p and route weight=%p without removing admin bindings",
  async (enabled, weight) => {
    const { channel } = await post<{ channel: { id: string } }>("/admin/v1/channels", {
      name: `availability-${weight}`,
      provider_preset: "http_api",
      base_url: `http://127.0.0.1:${upstream.port}/v2`,
    });
    await post(`/admin/v1/channels/${channel.id}/keys`, { label: "main", secret: "up-secret" });
    const service = await createService(`availability-${weight}`, [
      { channel_id: channel.id, weight },
    ]);
    const endpoint = await addEndpoint(service.id, { method: "GET", path: "/x" });
    await post("/admin/v1/pricing/versions", perCall(endpoint.model_id, "1"));
    await h.db`UPDATE public.channels SET enabled = ${enabled} WHERE id = ${channel.id}::uuid`;
    const { items } = await expectJson<{ items: CustomerApiServiceView[] }>(
      await h.clientReq("GET", "/api/v1/services", customerCookie),
      200,
    );
    expect(items.some((item) => item.slug === service.slug)).toBe(enabled && weight > 0);
    expect((await listServices()).find((item) => item.id === service.id)?.channels).toMatchObject([
      { channel_id: channel.id, weight },
    ]);
  },
);

test.each(["GET", "POST"])(
  "property: a pre-existing ordinary route cannot override the dedicated %s service binding after reload",
  async (method) => {
    const service = await createService(`stale-${method.toLowerCase()}`, [
      { channel_id: channelId },
    ]);
    const endpoint = await addEndpoint(service.id, { method, path: "/only" });
    await h.db`
      INSERT INTO public.model_routes (model_id,channel_id,upstream_model_id,priority)
      VALUES (${endpoint.model_id}::uuid,${h.channelId}::uuid,'stale',9999)
    `;
    const snapshot = await h.gateway.deps.snapshotStore.reload();
    expect(
      snapshot.routesByModelId.get(endpoint.model_id)?.map((route) => route.channelId),
    ).toEqual([channelId]);
    const boot = snapshot.modelsByPublicId.get("boot-model")!;
    expect(snapshot.routesByModelId.get(boot.id)?.map((route) => route.channelId)).toContain(
      h.channelId,
    );
  },
);
