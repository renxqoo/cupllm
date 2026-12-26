import type { FormulaCustomExtractor } from "./types.ts";

const DECIMAL = /^(0|[1-9][0-9]{0,20})(\.[0-9]{1,18})?$/;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PATH_DEPTH = 6;

export function readNonNegativeDecimal(raw: unknown): string | undefined {
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  const text =
    typeof raw === "string"
      ? raw.trim()
      : Number.isInteger(raw)
        ? String(raw)
        : raw.toFixed(12).replace(/\.?0+$/, "");
  return DECIMAL.test(text) ? text : undefined;
}

function readPath(payload: unknown, path: string): unknown {
  const segments = path.split(".");
  if (segments.length > MAX_PATH_DEPTH) return undefined;
  let current = payload;
  for (const [index, segment] of segments.entries()) {
    if (!segment || FORBIDDEN_SEGMENTS.has(segment)) return undefined;
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current))
      return segment === "length" && index === segments.length - 1 ? current.length : undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = Reflect.get(current, segment);
  }
  return current;
}

export function hasCustomMetric(
  payload: unknown,
  extractors: readonly FormulaCustomExtractor[] | undefined,
  source: FormulaCustomExtractor["source"],
): boolean {
  return (extractors ?? []).some(
    (extractor) =>
      extractor.source === source &&
      readNonNegativeDecimal(readPath(payload, extractor.path)) !== undefined,
  );
}

export function extractCustomMetrics(
  payload: unknown,
  extractors: readonly FormulaCustomExtractor[] | undefined,
  source: FormulaCustomExtractor["source"],
): Record<string, string> {
  return Object.fromEntries(
    (extractors ?? [])
      .filter((extractor) => extractor.source === source)
      .map(({ name, path, default_value }) => [
        name,
        readNonNegativeDecimal(readPath(payload, path)) ?? default_value ?? "0",
      ]),
  );
}
