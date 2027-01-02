import { describe, expect, test } from "bun:test";
import { perMillionRateToAtomRational } from "@gateway/kernel";
import { queryChannelHealthSummary } from "../routes/admin-channel-health-sla.ts";
import {
  createMockSql,
  createTestConsoleApps,
  makeSessionRow,
  TEST_ADMIN_ORIGIN,
} from "./mock-sql.ts";

const USER_ADMIN = "01960000-0000-7000-8000-00000000e001";
const MODEL_ID = "01960000-0000-7000-8000-00000000e002";
const PV_STD_ID = "01960000-0000-7000-8000-00000000e003";
const TS_ISO = "2026-12-24T12:00:00.000Z";

function adminReq(
  app: { request(path: string, init?: RequestInit): Response | Promise<Response> },
  method: string,
  path: string,
  body?: unknown,
) {
  return app.request(path, {
    method,
    headers: {
      cookie: "stg_admin_session=tok",
      origin: TEST_ADMIN_ORIGIN,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const makePvRow = (extra: Record<string, unknown> = {}) => ({
  id: PV_STD_ID,
  model_id: MODEL_ID,
  operation: "*",
  side: "CUSTOMER",
  currency: "USD",
  basis: "PROVIDER_USAGE",
  rates: { input_tokens: perMillionRateToAtomRational("1.00", "USD") },
  ceilings: {},
  pricing_spec: {},
  version: 1,
  effective_from: TS_ISO,
  effective_to: null,
  cancelled_at: null,
  is_dedicated: false,
  source: "SYNC",
  source_digest: "a".repeat(64),
  created_at: TS_ISO,
  ...extra,
});

describe("Console API T9 batching, caching, and query optimizations", () => {
  test("POST /admin/v1/pricing/sync/apply compiles rating plan once, overlays in-tx SUPPLIER cards, and batches MAX(version), UNNEST insert, and lifecycle resolution", async () => {
    const modelIds = Array.from(
      { length: 6 },
      (_, idx) => `01960000-0000-7000-8000-00000000e10${idx}`,
    );
    let planPriceQueries = 0;
    let maxVersionQueries = 0;
    let insertQueries = 0;
    let lifecycleQueries = 0;

    const db = createMockSql((q, vals) => {
      if (q.includes("FROM public.sessions s")) {
        return [
          makeSessionRow({ userId: USER_ADMIN, email: "admin@example.com", audience: "admin" }),
        ];
      }
      if (q.includes("SELECT code FROM public.currencies")) return [{ code: "USD" }];
      if (q.includes("SELECT code, decimals FROM public.currencies")) {
        return [{ code: "USD", decimals: 9 }];
      }
      if (q.includes("FROM public.models")) {
        return modelIds.map((id, idx) => ({
          id,
          public_id: `batch-model-${idx}`,
          context_window: 128000,
          max_output_tokens: 8192,
          kind: "model",
        }));
      }
      if (
        q.includes("FROM public.price_versions") &&
        q.includes("DISTINCT ON (model_id, operation, side, currency)")
      ) {
        planPriceQueries += 1;
        return [];
      }
      if (q.includes("coalesce(max(version), 0)::int AS max_version")) {
        maxVersionQueries += 1;
        return [];
      }
      if (q.startsWith("INSERT INTO public.price_versions") && q.includes("FROM UNNEST")) {
        insertQueries += 1;
        const ids = vals[2] as string[];
        const mids = vals[3] as string[];
        const sides = vals[4] as string[];
        const currencies = vals[5] as string[];
        const versions = vals[9] as number[];
        return ids.map((id, idx) =>
          makePvRow({
            id,
            model_id: mids[idx],
            side: sides[idx],
            currency: currencies[idx],
            version: versions[idx],
          }),
        );
      }
      if (q.includes("WITH clock AS") && q.includes("targets AS")) {
        lifecycleQueries += 1;
        const ids = vals[0] as string[];
        return ids.map((id) => ({ id, lifecycle_status: "ACTIVE" }));
      }
      return [];
    });

    const apps = createTestConsoleApps(db);
    const res = await adminReq(apps.adminApp, "POST", "/admin/v1/pricing/sync/apply", {
      source: "openrouter",
      entries: modelIds.map((model_id) => ({
        model_id,
        supplier_rates_usd: { input: "1.00", output: "2.00" },
        customer_rates_usd: { input: "1.50", output: "3.00" },
      })),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { applied_count: number; price_versions: unknown[] };
    expect(body.applied_count).toBe(6);
    expect(body.price_versions).toHaveLength(12);
    expect(planPriceQueries).toBe(1);
    expect(maxVersionQueries).toBe(1);
    expect(insertQueries).toBe(1);
    expect(lifecycleQueries).toBe(1);

    planPriceQueries = 0;
    const negRes = await adminReq(apps.adminApp, "POST", "/admin/v1/pricing/sync/apply", {
      source: "openrouter",
      entries: [
        {
          model_id: modelIds[0]!,
          supplier_rates_usd: { input: "5.00" },
          customer_rates_usd: { input: "1.00" },
        },
      ],
    });
    expect(negRes.status).toBe(422);
    expect(((await negRes.json()) as { error: { code: string } }).error.code).toBe(
      "negative_margin_detected",
    );
    expect(planPriceQueries).toBe(1);
    await apps.close();
  });

  test("GET /api/v1/models coalesces concurrent requests and caches per configEpoch, channel health summary coalesces concurrent queries, endpoints avoid NOT IN, and currencies short-circuit heavy tables", async () => {
    let modelListQueries = 0;
    let endpointPriceSql = "";
    let currencyHeavyQueries = 0;
    let healthSummaryQueries = 0;

    const db = createMockSql(async (q) => {
      if (q.includes("FROM public.sessions s")) {
        return [
          makeSessionRow({ userId: USER_ADMIN, email: "admin@example.com", audience: "admin" }),
        ];
      }
      if (q.includes("FROM public.models m")) {
        modelListQueries += 1;
        await Bun.sleep(5);
        return [
          {
            id: MODEL_ID,
            public_id: "cached-model",
            display_name: "Cached Model",
            provider_family: "openai",
            capabilities: ["chat"],
            allowed_operations: ["chat"],
            context_window: 128000,
            max_output_tokens: 8192,
            enabled: true,
            created_at: TS_ISO,
            route_count: "1",
          },
        ];
      }
      if (q.includes("FROM public.models WHERE public_id =")) {
        return [
          {
            id: MODEL_ID,
            public_id: "cached-model",
            display_name: "Cached Model",
            provider_family: "openai",
            capabilities: ["chat"],
            allowed_operations: ["chat"],
            context_window: 128000,
            max_output_tokens: 8192,
          },
        ];
      }
      if (
        q.includes("FROM public.price_versions") &&
        q.includes("DISTINCT ON (operation, currency)")
      ) {
        endpointPriceSql = q;
        return [];
      }
      if (q.includes("FROM public.currencies ORDER BY code ASC")) {
        return [
          {
            code: "USD",
            name: "Dollar",
            symbol: "$",
            decimals: 9,
            minor_digits: 2,
            kind: "FIAT",
            settlement_enabled: true,
            fiat_payment_enabled: true,
            created_at: TS_ISO,
          },
        ];
      }
      if (q.includes("SELECT code, kind, decimals, minor_digits FROM public.currencies")) {
        return [{ code: "EUR", kind: "FIAT", decimals: 9, minor_digits: 2 }];
      }
      if (q.includes("FROM public.organizations WHERE settlement_currency")) {
        return [{ in_use: true }];
      }
      if (q.includes("FROM public.wallet_transactions WHERE currency")) {
        currencyHeavyQueries += 1;
        return [{ in_use: false }];
      }
      if (q.includes("FROM public.channels") && q.includes("auto_disabled_reason")) {
        healthSummaryQueries += 1;
        await Bun.sleep(5);
        return [];
      }
      return [];
    });

    const apps = createTestConsoleApps(db);
    const [r1, r2, r3] = await Promise.all([
      apps.clientApp.request("/api/v1/models"),
      apps.clientApp.request("/api/v1/models"),
      apps.clientApp.request("/api/v1/models"),
    ]);
    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
    expect(modelListQueries).toBe(1);

    const r4 = await apps.clientApp.request("/api/v1/models");
    expect(r4.status).toBe(200);
    expect(modelListQueries).toBe(1);

    await apps.deps.invalidator.bumpConfigEpoch();
    const r5 = await apps.clientApp.request("/api/v1/models");
    expect(r5.status).toBe(200);
    expect(modelListQueries).toBe(2);

    const epRes = await apps.clientApp.request("/api/v1/models/cached-model/endpoints");
    expect(epRes.status).toBe(200);
    expect(endpointPriceSql).toContain("AND is_dedicated = false");
    expect(endpointPriceSql).not.toContain("NOT IN");

    const curPatch = await adminReq(apps.adminApp, "PATCH", "/admin/v1/currencies/EUR", {
      decimals: 6,
    });
    expect(curPatch.status).toBe(409);
    expect(currencyHeavyQueries).toBe(0);

    const [s1, s2] = await Promise.all([
      queryChannelHealthSummary(db, { window: "1h" }),
      queryChannelHealthSummary(db, { window: "1h" }),
    ]);
    expect(s1.generated_at_ms).toBe(s2.generated_at_ms);
    expect(healthSummaryQueries).toBe(1);
    await apps.close();
  });

  test("symptom: partition pruning window drops >24h recovered settlement charges in transaction drill-down and request-log detail", async () => {
    const orgId = "01960000-0000-7000-8000-00000000f101";
    const txId = "01960000-0000-7000-8000-00000000f102";
    const reqRecent = "01960000-0000-7000-8000-00000000f103";
    const reqOld = "01960000-0000-7000-8000-00000000f104";
    const chargeRecentId = "01960000-0000-7000-8000-00000000f105";
    const chargeOldId = "01960000-0000-7000-8000-00000000f106";
    const keyId = "01960000-0000-7000-8000-00000000f107";
    const ownerId = "01960000-0000-7000-8000-00000000f108";

    const txChargeQueries: string[] = [];
    const logChargeQueries: string[] = [];

    const makeTxCharge = (id: string, requestId: string, createdAt: string) => ({
      id,
      request_id: requestId,
      created_at: createdAt,
      organization_id: orgId,
      api_key_id: keyId,
      model_id: MODEL_ID,
      model_public_id: "gpt-4o",
      operation: "chat",
      status: "SETTLED",
      input_tokens: "100",
      output_tokens: "50",
      cache_read_tokens: "0",
      cache_write_5m_tokens: "0",
      cache_write_1h_tokens: "0",
      cache_write_12h_tokens: "0",
      reasoning_tokens: "0",
      media_units: "0",
      customer_currency: "USD",
      customer_cost_atoms: "1000",
      sub_deducted_atoms: "0",
      grant_deducted_atoms: "0",
      cash_deducted_atoms: "1000",
      refunded_atoms: "0",
      fx_rate_snapshot: null,
      latency_ms: 80,
      ttft_ms: 20,
      error_code: null,
    });

    const db = createMockSql((q) => {
      if (q.includes("FROM public.sessions s")) {
        return [
          makeSessionRow({ userId: ownerId, email: "owner@example.com", audience: "client" }),
        ];
      }
      if (q.includes("SELECT o.allowed_ip_cidrs, o.enforce_ip_allowlist_on_console")) {
        return [{ allowed_ip_cidrs: [], enforce_ip_allowlist_on_console: false }];
      }
      if (q.includes("SELECT role, suspended FROM public.org_members")) {
        return [{ role: "OWNER", suspended: false }];
      }
      if (q.includes("FROM public.wallet_transactions")) {
        return [
          {
            id: txId,
            organization_id: orgId,
            idempotency_key: "ub:recovery:1",
            kind: "USAGE_BATCH",
            currency: "USD",
            sub_delta_atoms: "0",
            grant_delta_atoms: "0",
            cash_delta_atoms: "-2000",
            grant_breakdown: [],
            subscription_id: null,
            reference_type: "usage_batch",
            reference_id: reqRecent,
            batch_count: 2,
            batch_request_ids: [reqRecent, reqOld],
            balance_version: "10",
            created_at: "2026-12-26T12:00:00.000Z",
          },
        ];
      }
      if (q.includes("FROM public.usage_charges uc LEFT JOIN public.models m")) {
        txChargeQueries.push(q);
        const recent = makeTxCharge(chargeRecentId, reqRecent, "2026-12-26T11:55:00.000Z");
        const old = makeTxCharge(chargeOldId, reqOld, "2026-12-24T00:00:00.000Z");
        if (q.includes("uc.created_at >=")) return [recent];
        return [recent, old];
      }
      if (q.includes("FROM public.inference_request_logs")) {
        return [
          {
            request_id: reqOld,
            started_at: "2026-12-24T00:00:00.000Z",
            charge_id: chargeOldId,
            organization_id: orgId,
            api_key_id: keyId,
            operation: "chat",
            model_public_id: "gpt-4o",
            http_status: 200,
            duration_ms: 120,
            ttft_ms: 25,
            error_code: null,
            error_message: null,
            response_id: null,
            app_referer: null,
            app_title: null,
            tags: [],
            attempts: [],
          },
        ];
      }
      if (q.includes("FROM public.usage_charges WHERE organization_id")) {
        logChargeQueries.push(q);
        if (q.includes("created_at >=")) return [];
        return [
          {
            id: chargeOldId,
            request_id: reqOld,
            created_at: "2026-12-26T12:00:00.000Z",
            model_id: MODEL_ID,
            operation: "chat",
            status: "SETTLED",
            input_tokens: "100",
            output_tokens: "50",
            cache_read_tokens: "0",
            cache_write_5m_tokens: "0",
            cache_write_1h_tokens: "0",
            cache_write_12h_tokens: "0",
            reasoning_tokens: "0",
            media_units: "0",
            customer_currency: "USD",
            customer_cost_atoms: "1000",
            refunded_atoms: "0",
            latency_ms: 120,
            ttft_ms: 25,
            error_code: null,
          },
        ];
      }
      return [];
    });

    const apps = createTestConsoleApps(db);
    const drillRes = await apps.clientApp.request(
      `/api/v1/orgs/${orgId}/transactions/${txId}/charges`,
      { method: "GET", headers: { cookie: "stg_client_session=tok" } },
    );
    expect(drillRes.status).toBe(200);
    const drillBody = (await drillRes.json()) as { items: { request_id: string }[] };
    expect(drillBody.items.map((item) => item.request_id)).toEqual([reqRecent, reqOld]);
    expect(txChargeQueries).toHaveLength(2);
    expect(txChargeQueries[0]).toContain("uc.created_at >=");
    expect(txChargeQueries[1]).not.toContain("uc.created_at >=");

    const logRes = await apps.clientApp.request(`/api/v1/orgs/${orgId}/request-logs/${reqOld}`, {
      method: "GET",
      headers: { cookie: "stg_client_session=tok" },
    });
    expect(logRes.status).toBe(200);
    const logBody = (await logRes.json()) as { charge: { id: string } | null };
    expect(logBody.charge?.id).toBe(chargeOldId);
    expect(logChargeQueries).toHaveLength(2);
    expect(logChargeQueries[0]).toContain("created_at >=");
    expect(logChargeQueries[1]).not.toContain("created_at >=");
    await apps.close();
  });

  test("symptom: publishDisplayRateCardsInTx queries MAX(version) without locking public.models in ascending id order", async () => {
    const executed: string[] = [];
    const db = createMockSql((q, vals) => {
      executed.push(q);
      if (q.includes("FROM public.sessions s")) {
        return [
          makeSessionRow({ userId: USER_ADMIN, email: "admin@example.com", audience: "admin" }),
        ];
      }
      if (q.includes("SELECT code FROM public.currencies")) return [{ code: "USD" }];
      if (q.includes("SELECT code, decimals FROM public.currencies")) {
        return [{ code: "USD", decimals: 9 }];
      }
      if (q.includes("FROM public.models")) {
        return [
          {
            id: MODEL_ID,
            public_id: "lock-order-model",
            context_window: 128000,
            max_output_tokens: 8192,
            kind: "model",
          },
        ];
      }
      if (q.startsWith("INSERT INTO public.price_versions") && q.includes("FROM UNNEST")) {
        const ids = vals[2] as string[];
        return ids.map((id, idx) => makePvRow({ id, version: idx + 1 }));
      }
      if (q.includes("WITH clock AS") && q.includes("targets AS")) {
        const ids = vals[0] as string[];
        return ids.map((id) => ({ id, lifecycle_status: "ACTIVE" }));
      }
      return [];
    });

    const apps = createTestConsoleApps(db);
    const res = await adminReq(apps.adminApp, "POST", "/admin/v1/pricing/sync/apply", {
      source: "openrouter",
      entries: [
        {
          model_id: MODEL_ID,
          supplier_rates_usd: { input: "1.00" },
          customer_rates_usd: { input: "2.00" },
        },
      ],
    });
    expect(res.status).toBe(200);
    const maxVersionIdx = executed.findIndex((q) =>
      q.includes("coalesce(max(version), 0)::int AS max_version"),
    );
    expect(maxVersionIdx).toBeGreaterThan(0);
    expect(executed[maxVersionIdx - 1]).toContain(
      "SELECT id FROM public.models WHERE id = ANY(?) ORDER BY id ASC FOR UPDATE",
    );
    await apps.close();
  });
});
