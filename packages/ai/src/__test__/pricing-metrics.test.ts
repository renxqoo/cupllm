import { describe, expect, test } from "bun:test";
import { extractRequestPricingMetrics, parseClientJson } from "../index.ts";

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

  test.each(["0.000000000000000001", "5.000000000000000001", "9007199254740.993"])(
    "property: video pricing preserves %s seconds across numeric and string aliases",
    (seconds) => {
      for (const fields of [
        `"seconds":${seconds}`,
        `"duration":${seconds}`,
        `"seconds":${seconds},"duration":"${seconds}"`,
        `"duration":${seconds},"seconds":"${seconds}"`,
      ]) {
        const body = parseClientJson(`{${fields}}`) as Record<string, unknown>;
        expect(extractRequestPricingMetrics("videos", body).seconds).toBe(seconds);
      }
    },
  );

  test.each([
    '"seconds":5,"duration":5.000000000000000001',
    '"seconds":5.0000000000000000001',
    ...["n", "width", "height", "steps", "num_inference_steps", "fps"].map(
      (field) => `"${field}":5.000000000000000001`,
    ),
  ])("property: binary rounding cannot make invalid pricing fields valid (%s)", (fields) => {
    const read = (input: string) =>
      extractRequestPricingMetrics(
        "videos",
        parseClientJson(`{${input}}`) as Record<string, unknown>,
      );
    expect(() => read(fields.replace(/5\.0+1/, "5"))).not.toThrow();
    expect(() => read(fields)).toThrow(
      expect.objectContaining({ status: 400, code: "invalid_request" }),
    );
  });

  test("megapixels use the smallest covering decimal at 12 places for every image size representation", () => {
    const cases: [number, number, string?][] = [
      [1024, 1024, "1"],
      [512, 512, "0.25"],
      [1023, 1023, "0.998047828675"],
      [514, 513, "0.251466751099"],
      [1, 1, "0.000000953675"],
    ];
    for (const width of [1, 511, 512, 513, 1023, 1024, 1025, 65_535, 65_536])
      for (const height of [3, 513, 1024, 65_535, 65_536]) cases.push([width, height]);
    for (const [width, height, expected] of cases) {
      const size = String(width) + "x" + height;
      const { megapixels } = extractRequestPricingMetrics("images", { width, height });
      expect(megapixels, size).toMatch(/^(0|[1-9][0-9]{0,20})(\.[0-9]{1,12})?$/);
      if (expected !== undefined) expect(megapixels, size).toBe(expected);
      const [whole, fraction = ""] = megapixels.split(".");
      const scaled = BigInt(whole + fraction.padEnd(12, "0"));
      const pixels = BigInt(width) * BigInt(height) * 10n ** 12n;
      expect(scaled * 1_048_576n, size).toBeGreaterThanOrEqual(pixels);
      expect((scaled - 1n) * 1_048_576n, size).toBeLessThan(pixels);
      expect(extractRequestPricingMetrics("images", { size }), size).toMatchObject({
        width: String(width),
        height: String(height),
        megapixels,
      });
    }
  });
});
