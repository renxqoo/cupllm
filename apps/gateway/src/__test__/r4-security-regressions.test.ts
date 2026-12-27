import { describe, expect, test } from "bun:test";
import { createMemoryQuotaGuard } from "@gateway/billing";
import type { SQL } from "bun";
import { createGatewayApp } from "../app.ts";
import { loadGatewayConfig } from "../config.ts";
import { resolveCustomerPricingSnapshot } from "../pricing.ts";
import { compileGatewayPricing, type PricingModelRef } from "../pricing-loader.ts";
import { createSubsidyBudgetTracker } from "../subsidy.ts";
import { TEST_KEY_HASH, TEST_KEY_PEPPER, TEST_KEYRING, TEST_RAW_KEY } from "./test-fixture.ts";

describe("R4 backend security & financial integrity unit regressions", () => {
  test("symptom: concurrent fallback subsidy attempts double-promise the hourly cap", async () => {
    const now = 1_700_000_000_000;
    const tracker = createSubsidyBudgetTracker(createMemoryQuotaGuard());
    const key = "route-a:org-1";
    const policy = {
      enabled: true,
      maxSubsidyPerRequestAtoms: 80n,
      maxSubsidyPerHourAtoms: 100n,
    };

    const [first, second] = await Promise.all([
      tracker.tryReserve(key, 60n, policy, now),
      tracker.tryReserve(key, 60n, policy, now),
    ]);
    expect(first).not.toBeNull();
    expect(second).toBeNull();

    expect(await tracker.settle(first!, 40n, now)).toBe(40n);
    expect(await tracker.canAbsorb(policy, key, 61n, now)).toBe(false);
    expect(await tracker.canAbsorb(policy, key, 60n, now)).toBe(true);

    const third = await tracker.tryReserve(key, 60n, policy, now);
    expect(third).not.toBeNull();
    expect(await tracker.canAbsorb(policy, key, 1n, now)).toBe(false);
    await tracker.release(third!);
    expect(await tracker.canAbsorb(policy, key, 60n, now)).toBe(true);

    expect(await tracker.canAbsorb(policy, key, 80n, now + 3_599_999)).toBe(false);
    expect(await tracker.canAbsorb(policy, key, 80n, now + 3_600_000)).toBe(true);
  });

  test("symptom: org_pricing_overrides with both wildcard (*) and exact operation (chat) collide with ambiguous_pricing", () => {
    const orgId = "01960000-0000-7000-8000-000000000010";
    const modelId = "01960000-0000-7000-8000-000000000020";
    const baseCardId = "01960000-0000-7000-8000-000000000030";
    const wildcardCardId = "01960000-0000-7000-8000-000000000031";
    const chatCardId = "01960000-0000-7000-8000-000000000032";

    const modelsById = new Map<string, PricingModelRef>([
      [
        modelId,
        {
          id: modelId,
          publicId: "gpt-override-test",
          contextWindow: 128_000,
          maxOutputTokens: 4_096,
        },
      ],
    ]);

    const compiled = compileGatewayPricing(
      {
        currencyRows: [{ code: "USD", decimals: 9 }],
        fxRows: [],
        activePriceRows: [
          {
            id: baseCardId,
            model_id: modelId,
            operation: "*",
            side: "CUSTOMER",
            currency: "USD",
            basis: "PROVIDER_USAGE",
            rates: {
              input_tokens: { numerator: "1000", denominator: "1" },
              output_tokens: { numerator: "2000", denominator: "1" },
            },
            ceilings: {},
            pricing_spec: {},
            version: 1,
            source_digest: "a".repeat(64),
          },
        ],
        referencedPriceRows: [
          {
            id: wildcardCardId,
            model_id: modelId,
            operation: "*",
            side: "CUSTOMER",
            currency: "USD",
            basis: "PROVIDER_USAGE",
            rates: {
              input_tokens: { numerator: "500", denominator: "1" },
              output_tokens: { numerator: "1000", denominator: "1" },
            },
            ceilings: {},
            pricing_spec: {},
            version: 1,
            source_digest: "b".repeat(64),
          },
          {
            id: chatCardId,
            model_id: modelId,
            operation: "chat",
            side: "CUSTOMER",
            currency: "USD",
            basis: "PROVIDER_USAGE",
            rates: {
              input_tokens: { numerator: "100", denominator: "1" },
              output_tokens: { numerator: "200", denominator: "1" },
            },
            ceilings: {},
            pricing_spec: {},
            version: 1,
            source_digest: "c".repeat(64),
          },
        ],
        modifierRows: [],
        overrideRows: [
          {
            id: "01960000-0000-7000-8000-000000000041",
            organization_id: orgId,
            model_id: modelId,
            operation: "*",
            override_kind: "EXACT_PRICE",
            price_version_id: wildcardCardId,
            multiplier_numerator: null,
            multiplier_denominator: null,
            enabled: true,
          },
          {
            id: "01960000-0000-7000-8000-000000000042",
            organization_id: orgId,
            model_id: modelId,
            operation: "chat",
            override_kind: "EXACT_PRICE",
            price_version_id: chatCardId,
            multiplier_numerator: null,
            multiplier_denominator: null,
            enabled: true,
          },
        ],
      },
      modelsById,
    );

    const chatSnap = resolveCustomerPricingSnapshot({
      plan: compiled.pricingPlan,
      modelPublicId: "gpt-override-test",
      operation: "chat",
      currency: "USD",
      ratedAtIso: "2026-12-22T00:00:00.000Z",
      organizationId: orgId,
    });
    expect(chatSnap?.snapshot.rate_card_id).toBe(chatCardId);

    const embSnap = resolveCustomerPricingSnapshot({
      plan: compiled.pricingPlan,
      modelPublicId: "gpt-override-test",
      operation: "embeddings",
      currency: "USD",
      ratedAtIso: "2026-12-22T00:00:00.000Z",
      organizationId: orgId,
    });
    expect(embSnap?.snapshot.rate_card_id).toBe(wildcardCardId);
  });

  test("symptom: GET /v1/generation leaks internal supplier rate card id sc in pricing_snapshot", async () => {
    const mockDb = (async (strings: TemplateStringsArray) => {
      const q = strings.join("?");
      if (q.includes("FROM public.api_keys")) {
        return [
          {
            id: "01960000-0000-7000-8000-000000000031",
            organization_id: "01960000-0000-7000-8000-000000000041",
            key_hash: TEST_KEY_HASH,
            key_prefix: "sk-test-",
            name: "rem-key",
            allowed_models: null,
            rpm_limit: null,
            tpm_limit: null,
            max_concurrency: null,
            spend_limit_atoms: null,
            spend_limit_window: null,
            enabled: true,
            expires_at: null,
            settlement_currency: "USD",
            min_balance_atoms: "0",
            org_max_concurrency: 100,
            org_disabled: false,
            org_overdraft_limit_atoms: null,
            org_matured_topup_atoms: "0",
            org_charged_back: false,
          },
        ];
      }
      if (q.includes("FROM public.usage_charges")) {
        return [
          {
            id: "01960000-0000-7000-8000-000000000090",
            request_id: "01960000-0000-7000-8000-000000000091",
            response_id: "chatcmpl-gen-1",
            model_public_id: "gpt-4o",
            operation: "chat",
            channel_name: "ch-1",
            input_tokens: "100",
            output_tokens: "50",
            cache_read_tokens: "0",
            reasoning_tokens: "0",
            media_units: "0",
            customer_cost_atoms: "400000",
            customer_currency: "USD",
            latency_ms: 120,
            ttft_ms: 35,
            pricing_snapshot: {
              v: 1,
              cc: "01960000-0000-7000-8000-000000000003",
              sc: "01960000-0000-7000-8000-000000000002",
              sc_error: "invalid_formula",
              rc_error: "invalid_formula",
              cur: "USD",
              fx: null,
              mods: [],
            },
            created_at: "2026-12-22T00:00:00.000Z",
          },
        ];
      }
      return [];
    }) as unknown as SQL;

    const gw = createGatewayApp({
      db: mockDb,
      quotaGuard: createMemoryQuotaGuard(),
      config: loadGatewayConfig({
        DATABASE_URL: "postgres://u:p@127.0.0.1:5432/db",
        REDIS_URL: "redis://127.0.0.1:1",
        ENCRYPTION_KEYS: TEST_KEYRING,
        KEY_PEPPER: TEST_KEY_PEPPER,
      }),
    });
    try {
      const res = await gw.app.fetch(
        new Request("http://gw.local/v1/generation?id=chatcmpl-gen-1", {
          headers: { authorization: `Bearer ${TEST_RAW_KEY}` },
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: { pricing_snapshot: Record<string, unknown> | null };
      };
      expect(body.data.pricing_snapshot).not.toBeNull();
      expect("sc" in body.data.pricing_snapshot!).toBe(false);
      expect("sc_error" in body.data.pricing_snapshot!).toBe(false);
      expect("rc_error" in body.data.pricing_snapshot!).toBe(false);
      expect(body.data.pricing_snapshot?.cc).toBe("01960000-0000-7000-8000-000000000003");
    } finally {
      await gw.close();
    }
  });
});
