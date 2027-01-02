import { expect, test } from "bun:test";
import {
  compileRatingPlanFromRows,
  compileSnapshot,
  resolvePricingSnapshotForCard,
} from "@gateway/kernel";
import {
  evaluateSnapshotAtoms,
  quoteReservationAtoms,
  resolveCustomerPricingSnapshot,
} from "../pricing.ts";

const RATED_AT = "2026-06-01T12:00:00.000Z";

test.each(["base", "override"] as const)(
  "property: wildcard %s prices cannot under-reserve a large model or raise another model's hold",
  (mode) => {
    const models = [4096, 128_000, 128_001, 200_000_001, 2_147_483_647].map((contextWindow, i) => ({
      id: String(i),
      publicId: `model-${i}`,
      contextWindow,
      maxOutputTokens: [2048, 16_384, 16_385, 131_072, 10_000_000][i]!,
    }));
    const rate = (atoms: number) => ({ numerator: String(atoms), denominator: "1" });
    const wildcard = {
      id: "global",
      model_id: null,
      operation: "chat",
      side: "CUSTOMER",
      currency: "USD",
      basis: "PROVIDER_USAGE",
      rates: { input_tokens: rate(2000), output_tokens: rate(4000) },
      ceilings: {},
      pricing_spec: {},
    } as const;
    const override = {
      ...wildcard,
      id: "account-price",
      rates: { input_tokens: rate(1500), output_tokens: rate(4000) },
      ceilings: { input_tokens: "4000", output_tokens: "2000" },
    };
    const { pricingPlan: plan } = compileRatingPlanFromRows({
      modelsById: new Map(models.map((model) => [model.id, model])),
      activePriceRows: [wildcard],
      referencedPriceRows: [override],
      overrideRows: [
        {
          id: "override",
          organization_id: "vip",
          model_id: null,
          operation: "chat",
          override_kind: "EXACT_PRICE",
          price_version_id: override.id,
          multiplier_numerator: null,
          multiplier_denominator: null,
          enabled: true,
        },
      ],
    });
    const inputRate = mode === "override" ? 1500n : 2000n;
    for (const { publicId, contextWindow, maxOutputTokens } of [...models].reverse()) {
      const snap = resolveCustomerPricingSnapshot({
        plan,
        modelPublicId: publicId,
        operation: "chat",
        currency: "USD",
        ratedAtIso: RATED_AT,
        organizationId: mode === "override" ? "vip" : "regular",
      })!;
      for (const input of [contextWindow, contextWindow - 1, 1]) {
        const measurement = { estimatedInputTokens: input };
        const billed = BigInt(input) * inputRate;
        expect(quoteReservationAtoms(snap, measurement, 0), publicId).toBe(billed);
        for (const bound of [maxOutputTokens, "ceiling"] as const) {
          expect(quoteReservationAtoms(snap, measurement, bound), publicId).toBe(
            billed + BigInt(maxOutputTokens) * 4000n,
          );
        }
        expect(
          evaluateSnapshotAtoms(snap, {
            input_tokens: String(input),
            output_tokens: String(maxOutputTokens),
          }),
        ).toBe(billed + BigInt(maxOutputTokens) * 4000n);
      }
    }
  },
);

test.each([128_001, 200_000_001, 2_147_483_647])(
  "property: at context %i missing formula write ceilings and zero token ceilings cannot shrink the hold",
  (contextWindow) => {
    const model = { id: "id", publicId: "large", contextWindow, maxOutputTokens: 65536 };
    for (const field of ["cache_write_tokens", "cache_write_1h_tokens", "input_tokens"] as const) {
      const input = field === "input_tokens";
      const { pricingPlan: plan } = compileRatingPlanFromRows({
        modelsById: new Map([[model.id, model]]),
        activePriceRows: [
          {
            id: "text",
            model_id: model.id,
            operation: "chat",
            side: "CUSTOMER",
            currency: "USD",
            basis: "PROVIDER_USAGE",
            rates: input ? { input_tokens: { numerator: "2", denominator: "1" } } : {},
            ceilings: input ? { input_tokens: "0" } : {},
            pricing_spec: input
              ? {}
              : {
                  formula: { version: 1, mode: "expression", expr: `${field} * 0.000000002` },
                },
          },
        ],
      });
      const snap = resolveCustomerPricingSnapshot({
        plan,
        modelPublicId: model.publicId,
        operation: "chat",
        currency: "USD",
        ratedAtIso: RATED_AT,
        organizationId: "regular",
      })!;
      const total = BigInt(contextWindow) * 2n;
      expect(quoteReservationAtoms(snap, {}, 0), field).toBe(total);
      expect(evaluateSnapshotAtoms(snap, { [field]: String(contextWindow) }), field).toBe(total);
    }
  },
);

test.each([32_000, 200_000_001])(
  "property: a copied wildcard card with a 12h subset must reserve both its subset and model window %i",
  (contextWindow) => {
    const model = { id: "m", publicId: "model", contextWindow, maxOutputTokens: 4096 };
    const { pricingPlan, referencedCardsById } = compileRatingPlanFromRows({
      modelsById: new Map([[model.id, model]]),
      activePriceRows: [
        {
          id: "wild",
          model_id: null,
          operation: "chat",
          side: "CUSTOMER",
          currency: "USD",
          basis: "PROVIDER_USAGE",
          rates: {
            cache_write_tokens: { numerator: "1", denominator: "1" },
            cache_write_12h_tokens: { numerator: "2", denominator: "1" },
          },
          ceilings: { cache_write_12h_tokens: "64000" },
          pricing_spec: {},
        },
      ],
    });
    const card = referencedCardsById.get("wild")!;
    for (const source of [card, { ...card }]) {
      const snapshot = compileSnapshot(
        resolvePricingSnapshotForCard(pricingPlan, source, {
          side: "CUSTOMER",
          currency: "USD",
          model: model.publicId,
          operation: "chat",
          rated_at: RATED_AT,
        }),
      );
      const count = String(Math.max(64_000, contextWindow));
      expect(quoteReservationAtoms(snapshot, {}, 0)).toBe(2n * BigInt(count));
      expect(
        evaluateSnapshotAtoms(snapshot, {
          cache_write_tokens: count,
          cache_write_12h_tokens: count,
        }),
      ).toBe(2n * BigInt(count));
    }
  },
);

test.each([100, 16000, 32000])(
  "property: an explicit formula cache cap of %i survives a video model window of 16000",
  (cap) => {
    const model = { id: "clip", publicId: "video", contextWindow: 16000, maxOutputTokens: 4096 };
    for (const field of ["cache_write_tokens", "cache_write_12h_tokens"] as const) {
      const { pricingPlan: plan } = compileRatingPlanFromRows({
        modelsById: new Map([[model.id, model]]),
        activePriceRows: [
          {
            id: "video",
            model_id: null,
            operation: "videos",
            side: "CUSTOMER",
            currency: "USD",
            basis: "PROVIDER_USAGE",
            rates: {},
            ceilings: { cache_write_tokens: String(cap), cache_write_12h_tokens: String(cap) },
            pricing_spec: {
              formula: {
                version: 1,
                mode: "expression",
                expr: field + " * 0.005",
                async_calibrate: true,
              },
            },
          },
        ],
      });
      const snap = resolveCustomerPricingSnapshot({
        plan,
        modelPublicId: model.publicId,
        operation: "videos",
        currency: "USD",
        ratedAtIso: RATED_AT,
        organizationId: "regular",
      })!;
      expect(quoteReservationAtoms(snap, {}, 0), field).toBe(BigInt(cap) * 5_000_000n);
      expect(
        evaluateSnapshotAtoms(snap, {
          cache_write_tokens: String(cap),
          cache_write_12h_tokens: String(cap),
        }),
        field,
      ).toBe(BigInt(cap) * 5_000_000n);
    }
  },
);
