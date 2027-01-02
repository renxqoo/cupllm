import { decimalQuantity, normalizedNumber, numberLiteral } from "@gateway/ai/values";
import type { FormulaCustomExtractor } from "./types.ts";

const DECIMAL = /^(0|[1-9][0-9]{0,20})(\.[0-9]{1,18})?$/;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PATH_DEPTH = 6;

export function readNonNegativeDecimal(raw: unknown, literal?: string): string | undefined {
  if (typeof raw === "string") {
    const text = raw.trim();
    return DECIMAL.test(text) ? text : undefined;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  if (literal === undefined && Number.isSafeInteger(raw)) return String(raw);
  try {
    return decimalQuantity(normalizedNumber(literal ?? String(raw)), 21);
  } catch {
    return undefined;
  }
}

function readPath(payload: unknown, path: string): string | undefined {
  const segments = path.split(".");
  if (segments.length > MAX_PATH_DEPTH) return undefined;
  let current = payload;
  for (const [index, segment] of segments.entries()) {
    if (!segment || FORBIDDEN_SEGMENTS.has(segment)) return undefined;
    if (current === null || typeof current !== "object") return undefined;
    const last = index === segments.length - 1;
    if (Array.isArray(current))
      return segment === "length" && last ? String(current.length) : undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    const value = Reflect.get(current, segment);
    if (last) return readNonNegativeDecimal(value, numberLiteral(current, segment));
    current = value;
  }
  return undefined;
}

export function hasCustomMetric(
  payload: unknown,
  extractors: readonly FormulaCustomExtractor[] | undefined,
  source: FormulaCustomExtractor["source"],
): boolean {
  return (extractors ?? []).some(
    (extractor) => extractor.source === source && readPath(payload, extractor.path) !== undefined,
  );
}

export function extractCustomMetrics(
  payload: unknown,
  extractors: readonly FormulaCustomExtractor[] | undefined,
  source: FormulaCustomExtractor["source"],
  previous?: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    (extractors ?? [])
      .filter((extractor) => extractor.source === source)
      .map(({ name, path, default_value }) => [
        name,
        readPath(payload, path) ??
          (previous && Object.hasOwn(previous, name) ? previous[name] : undefined) ??
          default_value ??
          "0",
      ]),
  );
}
