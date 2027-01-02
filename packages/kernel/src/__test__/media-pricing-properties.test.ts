import { expect, test } from "bun:test";
import {
  compileRatingPlan,
  compileRatingPlanFromRows,
  previewAndValidateFormula,
  evaluateSnapshotAtoms,
  resolvePricingSnapshot,
  type RateCard,
} from "../index.ts";
import { quoteSnapshotReservation } from "../../../../tests/support/snapshot-pricing.ts";

const R = (numerator: string) => ({ numerator, denominator: "1" });

test("property: flat partitioned output reserves the most expensive legal split", () => {
  for (const [ordinary, audio, image] of [
    [2, 7, 3],
    [5, 2, 3],
    [3, 3, 7],
  ] as const) {
    for (const output of [1, 5, 10]) {
      const card: RateCard = {
        id: "partition-probe",
        side: "SUPPLIER",
        currency: "USD",
        basis: "PROVIDER_USAGE",
        media_pricing: "partitioned",
        rates: {
          output_tokens: R(String(ordinary)),
          audio_output_tokens: R(String(audio)),
          image_output_tokens: R(String(image)),
        },
        ceilings: { output_tokens: "10", audio_output_tokens: "6", image_output_tokens: "4" },
      };
      const snapshot = resolvePricingSnapshot(compileRatingPlan({ rateCards: [card] }), {
        side: "SUPPLIER",
        currency: "USD",
        model: "media",
        operation: "chat",
        rated_at: "2026-12-11T10:00:00Z",
      });
      let max = 0;
      for (let a = 0; a <= 6; a++) {
        for (let i = 0; i <= 4 && a + i <= output; i++) {
          max = Math.max(max, (output - a - i) * ordinary + a * audio + i * image);
        }
      }
      const quote = quoteSnapshotReservation(snapshot, {}, output);
      expect(quote.amount_atoms).toBe(String(max));
      expect(evaluateSnapshotAtoms(snapshot, quote.worst_case_usage)).toBe(BigInt(max));
    }
  }
});

test("property: partitioned media token prices exclude those tokens from ordinary rates", () => {
  for (const media_pricing of ["partitioned", "surcharge"] as const) {
    const card: RateCard = {
      id: "audio-" + media_pricing,
      side: "CUSTOMER",
      basis: "PROVIDER_USAGE",
      currency: "USD",
      media_pricing,
      rates: {
        input_tokens: R("2"),
        output_tokens: R("4"),
        audio_input_tokens: R("10"),
        audio_output_tokens: R("20"),
      },
      ceilings: {
        input_tokens: "20",
        output_tokens: "8",
        audio_input_tokens: "20",
        audio_output_tokens: "8",
      },
    };
    const snapshot = resolvePricingSnapshot(compileRatingPlan({ rateCards: [card] }), {
      side: "CUSTOMER",
      currency: "USD",
      model: "audio-model",
      operation: "chat",
      rated_at: "2026-12-11T10:00:00Z",
    });
    const reserved = BigInt(quoteSnapshotReservation(snapshot, {}, 8).amount_atoms);
    for (const input of [0, 12, 20]) {
      for (const output of [0, 3, 8]) {
        const ordinaryInput = media_pricing === "partitioned" ? 20 - input : 20;
        const ordinaryOutput = media_pricing === "partitioned" ? 8 - output : 8;
        const cost = evaluateSnapshotAtoms(snapshot, {
          input_tokens: "20",
          output_tokens: "8",
          audio_input_tokens: String(input),
          audio_output_tokens: String(output),
        });
        expect(cost).toBe(
          BigInt(ordinaryInput * 2 + ordinaryOutput * 4 + input * 10 + output * 20),
        );
        expect(reserved).toBeGreaterThanOrEqual(cost);
      }
    }
    if (media_pricing === "partitioned") {
      expect(() =>
        evaluateSnapshotAtoms(snapshot, {
          input_tokens: "12",
          cached_input_tokens: "8",
          output_tokens: "8",
          audio_input_tokens: "12",
          audio_output_tokens: "3",
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_upstream_usage" }));
    }
  }
});

for (const field of [
  "audio_input_tokens",
  "image_input_tokens",
  "video_input_tokens",
  "audio_output_tokens",
  "image_output_tokens",
] as const) {
  test.each(["formula", "structured"])(
    "property: %s prices for " + field + " reserve the whole model window for every output",
    (kind) => {
      const model = {
        id: "m",
        publicId: "long",
        contextWindow: 200_000_001,
        maxOutputTokens: 1_000_000,
      };
      const { pricingPlan } = compileRatingPlanFromRows({
        modelsById: new Map([[model.id, model]]),
        activePriceRows: [
          {
            id: "media",
            model_id: null,
            operation: "chat",
            side: "CUSTOMER",
            currency: "USD",
            basis: "PROVIDER_USAGE",
            rates: kind === "formula" ? {} : { [field]: R("2") },
            ceilings: {},
            pricing_spec:
              kind === "formula"
                ? { formula: { version: 1, mode: "expression", expr: field + " * 0.000000002" } }
                : {},
          },
        ],
      });
      const snapshot = resolvePricingSnapshot(pricingPlan, {
        side: "CUSTOMER",
        currency: "USD",
        model: model.publicId,
        operation: "chat",
        rated_at: "2026-12-11T10:00:00Z",
      });
      for (const candidates of [1, 3]) {
        const output = field.endsWith("_output_tokens");
        const amount = String(output ? model.maxOutputTokens * candidates : model.contextWindow);
        const usage = { [field]: amount, [output ? "output_tokens" : "input_tokens"]: amount };
        const quote = quoteSnapshotReservation(snapshot, { candidates }, "ceiling");
        expect(quote.amount_atoms, "candidates=" + candidates).toBe(String(BigInt(amount) * 2n));
        expect(evaluateSnapshotAtoms(snapshot, usage)).toBe(BigInt(amount) * 2n);
      }
    },
  );
}

test.each(["image_input_tokens", "cache_write_tokens", "audio_output_tokens"])(
  "property: formula preview must cover a model-sized %s probe without explicit ceilings",
  (field) => {
    const count = field === "audio_output_tokens" ? 1_000_000 : 200_000_001;
    const preview = previewAndValidateFormula({
      side: "CUSTOMER",
      currency: "USD",
      operation: "chat",
      spec: { version: 1, mode: "expression", expr: field + " * 0.000000002" },
      contextWindow: 200_000_001,
      maxOutputTokens: 1_000_000,
      customProbes: [
        {
          label: "full",
          usage: { [field]: String(count) },
          measurement: {},
          outputBound: 1_000_000,
        },
      ],
    });
    expect(preview.valid, preview.errors.join(", ")).toBe(true);
    expect(preview.samples[0]).toMatchObject({
      actual_atoms: String(count * 2),
      reserve_atoms: String(count * 2),
    });
  },
);
