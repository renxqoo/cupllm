import { describe, expect, test } from "bun:test";
import { extractRequestPricingMetrics } from "../pricing-metrics.ts";

describe("packages/ai request pricing metrics extraction", () => {
  test("extracts exact terminating decimal megapixels, steps, documents, fps, and seconds", () => {
    const img = extractRequestPricingMetrics("images", {
      size: "1024x2048",
      n: 2,
      steps: 25,
    });
    expect(img).toEqual({
      n: "2",
      width: "1024",
      height: "2048",
      megapixels: "2",
      steps: "25",
      documents: "0",
      fps: "0",
      seconds: "0",
    });

    const imgFrac = extractRequestPricingMetrics("images", {
      width: 1792,
      height: 1024,
      num_inference_steps: 30,
    });
    expect(imgFrac.megapixels).toBe("1.75");
    expect(imgFrac.steps).toBe("30");

    const rerank = extractRequestPricingMetrics("rerank", {
      documents: ["a", "b", "c"],
    });
    expect(rerank.documents).toBe("3");

    const vid = extractRequestPricingMetrics("videos", {
      seconds: "7.5",
      fps: 24,
    });
    expect(vid.seconds).toBe("7.5");
    expect(vid.fps).toBe("24");
  });

  test("symptom: computeExactMegapixels emits 19-20 fractional digits for non-multiple-of-4 pixel counts", () => {
    const decimal18Re = /^(0|[1-9][0-9]{0,20})(\.[0-9]{1,18})?$/;
    const cases: readonly [number, number, string | undefined][] = [
      [1024, 1024, "1"],
      [512, 512, "0.25"],
      [1023, 1023, "0.998047828675"],
      [514, 513, "0.251466751099"],
      [1, 1, "0.000000953675"],
    ];
    for (const [width, height, expected] of cases) {
      const { megapixels } = extractRequestPricingMetrics("images", { width, height });
      expect(megapixels, `${width}x${height}`).toMatch(decimal18Re);
      if (expected !== undefined) expect(megapixels).toBe(expected);
      const [intStr, fracStr = ""] = megapixels.split(".");
      expect(fracStr.length).toBeLessThanOrEqual(18);
      const scale = 10n ** BigInt(fracStr.length);
      const scaledVal = BigInt(intStr!) * scale + BigInt(fracStr || "0");
      const exactPixels = BigInt(width) * BigInt(height);
      expect(scaledVal * (1n << 20n)).toBeGreaterThanOrEqual(exactPixels * scale);
    }
  });
});
