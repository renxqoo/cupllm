import { describe, expect, test } from "bun:test";
import { extractCustomMetrics } from "../index.ts";

describe("formula custom metrics", () => {
  test("extracts safe dot-path custom metrics and blocks prototype pollution paths", () => {
    const extracted = extractCustomMetrics(
      { usage: { compute_seconds: 12.5 }, extra: { quality: "2" } },
      [
        { name: "compute_sec", source: "response", path: "usage.compute_seconds", ceiling: "600" },
        { name: "quality", source: "response", path: "extra.quality", ceiling: "10" },
        {
          name: "missing_def",
          source: "response",
          path: "usage.none",
          default_value: "3",
          ceiling: "10",
        },
        { name: "req_only", source: "request", path: "extra.quality", default_value: "9" },
        {
          name: "unsafe",
          source: "response",
          path: "__proto__.polluted",
          default_value: "0",
          ceiling: "10",
        },
      ],
      "response",
    );
    expect(extracted).toEqual({
      compute_sec: "12.5",
      quality: "2",
      missing_def: "3",
      unsafe: "0",
    });
  });
});

test.each([1, 6, 7, 12, 13, 17, 18])(
  "property: numeric and decimal measurements retain the same positive unit at scale %i",
  (scale) => {
    const literal = "0." + "0".repeat(scale - 1) + "1";
    const extractor = { name: "time", path: "v", source: "response", ceiling: "1" } as const;
    for (const value of [literal, Number(literal)]) {
      expect(extractCustomMetrics({ v: value }, [extractor], "response")).toEqual({
        time: literal,
      });
    }
  },
);
