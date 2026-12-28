import { ModelError } from "../../values/errors.ts";
import { NumericLiteralError, normalizedNumber } from "../../values/numbers.ts";

const numericLiterals = new WeakMap<object, Map<string, { literal: string; value: number }>>();
const hasTrackedExact = new WeakSet<object>();
let anyExactLiteralsTracked = false;

export function normalizedProviderNumber(source: string): ReturnType<typeof normalizedNumber> {
  try {
    return normalizedNumber(source);
  } catch (error) {
    if (error instanceof NumericLiteralError) throw new ModelError(502, error.code, error.message);
    throw error;
  }
}

export function hasExactLiterals(parent: object): boolean {
  return anyExactLiteralsTracked && numericLiterals.has(parent);
}

export function numberLiteral(parent: object, key: string): string | undefined {
  if (!anyExactLiteralsTracked) return undefined;
  const entry = numericLiterals.get(parent)?.get(key);
  return entry && Object.is(entry.value, Reflect.get(parent, key)) ? entry.literal : undefined;
}

export function scalarText(parent: object, key: string): string | undefined {
  const value: unknown = Reflect.get(parent, key);
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return numberLiteral(parent, key) ?? String(value);
}

export function clearExactProperty(parent: object, key: string): void {
  if (!anyExactLiteralsTracked) return;
  numericLiterals.get(parent)?.delete(key);
}

export function setExactProperty(parent: object, key: string, literal: string): void {
  const value = Reflect.get(parent, key);
  if (typeof value !== "number") throw new TypeError("Exact numeric property must be a number");
  let fields = numericLiterals.get(parent);
  if (!fields) numericLiterals.set(parent, (fields = new Map()));
  fields.set(key, { literal, value });
  hasTrackedExact.add(parent);
  anyExactLiteralsTracked = true;
}

export function trackExactChild<T extends object>(parent: T, child: object): T {
  if (anyExactLiteralsTracked && hasTrackedExact.has(child)) hasTrackedExact.add(parent);
  return parent;
}

const rawJson = (JSON as JSON & { rawJSON: (source: string) => unknown }).rawJSON;

type JsonBudget = { readonly depth: number; readonly fields: number; readonly numbers: number };

const providerBudget: JsonBudget = { depth: 1_000, fields: Infinity, numbers: Infinity };
const clientBudget: JsonBudget = { depth: 64, fields: 100_000, numbers: 10_000 };

function parseExactJson(
  source: string,
  preserveMeteringIntegers: boolean,
  budget: JsonBudget,
): unknown {
  let needsReviver = false;
  const len = source.length;
  const checkDepth = len >= budget.depth;
  const checkFields = len >= budget.fields;
  if (!checkDepth && !checkFields) {
    for (let i = 0; i < len; i++) {
      const code = source.charCodeAt(i);
      if (code === 34) {
        let j = i + 1;
        for (;;) {
          const quote = source.indexOf('"', j);
          if (quote === -1) {
            i = len;
            break;
          }
          if (source.charCodeAt(quote - 1) !== 92) {
            i = quote;
            break;
          }
          let slashes = 1;
          let k = quote - 2;
          while (k > i && source.charCodeAt(k) === 92) {
            slashes++;
            k--;
          }
          if ((slashes & 1) === 0) {
            i = quote;
            break;
          }
          j = quote + 1;
        }
      } else if ((code >= 48 && code <= 57) || code === 45) {
        const numStart = i;
        let hasFloatOrExp = false;
        while (i + 1 < len) {
          const next = source.charCodeAt(i + 1);
          if (next >= 48 && next <= 57) {
            i++;
          } else if (next === 46 || next === 101 || next === 69 || next === 43 || next === 45) {
            hasFloatOrExp = true;
            i++;
          } else {
            break;
          }
        }
        if (hasFloatOrExp) {
          const raw = source.slice(numStart, i + 1);
          const parsed = Number(raw);
          if (
            String(parsed) !== raw ||
            (preserveMeteringIntegers && Number.isInteger(parsed) && !Number.isSafeInteger(parsed))
          ) {
            needsReviver = true;
            break;
          }
        } else {
          const digitCount = code === 45 ? i - numStart : i + 1 - numStart;
          if (
            digitCount >= 16 ||
            (code === 45 && i > numStart && source.charCodeAt(numStart + 1) === 48)
          ) {
            needsReviver = true;
            break;
          }
        }
      }
    }
  } else {
    let depth = 0;
    let fields = 0;
    const containers = checkFields ? new Uint8Array(budget.depth + 1) : null;
    for (let i = 0; i < len; i++) {
      const code = source.charCodeAt(i);
      if (code === 34) {
        let j = i + 1;
        for (;;) {
          const quote = source.indexOf('"', j);
          if (quote === -1) {
            i = len;
            break;
          }
          if (source.charCodeAt(quote - 1) !== 92) {
            i = quote;
            break;
          }
          let slashes = 1;
          let k = quote - 2;
          while (k > i && source.charCodeAt(k) === 92) {
            slashes++;
            k--;
          }
          if ((slashes & 1) === 0) {
            i = quote;
            break;
          }
          j = quote + 1;
        }
      } else if (code === 123 || code === 91) {
        if (++depth > budget.depth) {
          throw new ModelError(502, "json_limit", "JSON nesting exceeds protocol budget");
        }
        if (containers) containers[depth] = code === 123 ? 1 : 0;
      } else if (code === 125 || code === 93) {
        if (depth > 0) depth--;
      } else if (code === 58) {
        if (containers && depth > 0 && containers[depth] === 1 && ++fields > budget.fields) {
          throw new ModelError(502, "json_limit", "JSON field count exceeds protocol budget");
        }
      } else if (code === 44) {
        if (containers && depth > 0 && containers[depth] === 0 && ++fields > budget.fields) {
          throw new ModelError(502, "json_limit", "JSON field count exceeds protocol budget");
        }
      } else if (!needsReviver && ((code >= 48 && code <= 57) || code === 45)) {
        const numStart = i;
        let hasFloatOrExp = false;
        while (i + 1 < len) {
          const next = source.charCodeAt(i + 1);
          if (next >= 48 && next <= 57) {
            i++;
          } else if (next === 46 || next === 101 || next === 69 || next === 43 || next === 45) {
            hasFloatOrExp = true;
            i++;
          } else {
            break;
          }
        }
        if (hasFloatOrExp) {
          const raw = source.slice(numStart, i + 1);
          const parsed = Number(raw);
          if (
            String(parsed) !== raw ||
            (preserveMeteringIntegers && Number.isInteger(parsed) && !Number.isSafeInteger(parsed))
          ) {
            needsReviver = true;
          }
        } else {
          const digitCount = code === 45 ? i - numStart : i + 1 - numStart;
          if (
            digitCount >= 16 ||
            (code === 45 && i > numStart && source.charCodeAt(numStart + 1) === 48)
          ) {
            needsReviver = true;
          }
        }
      }
    }
  }

  if (!needsReviver) {
    try {
      return JSON.parse(source);
    } catch {
      throw new ModelError(502, "invalid_upstream_json", "Provider returned malformed JSON");
    }
  }

  let tracked = 0;
  const parse = JSON.parse as (
    source: string,
    reviver: (this: object, key: string, value: unknown, context?: { source?: string }) => unknown,
  ) => unknown;
  try {
    const parsed = parse(source, function (key, value, context) {
      if (value !== null && typeof value === "object" && hasTrackedExact.has(value)) {
        hasTrackedExact.add(this);
        return value;
      }
      if (typeof value !== "number" || !context?.source) return value;
      if (!preserveMeteringIntegers || !Number.isInteger(value) || Number.isSafeInteger(value)) {
        const serialized = String(value);
        if (serialized === context.source) return value;
        const exact = normalizedNumber(context.source);
        const rounded = Number.isFinite(value) ? normalizedNumber(serialized) : undefined;
        if (
          rounded &&
          exact.digits === rounded.digits &&
          exact.exponent === rounded.exponent &&
          exact.negative === rounded.negative
        ) {
          return value;
        }
      }
      if (++tracked > budget.numbers) {
        throw new ModelError(502, "numeric_limit", "Too many extended precision numeric fields");
      }
      let map = numericLiterals.get(this);
      if (!map) {
        map = new Map();
        numericLiterals.set(this, map);
      }
      map.set(key, { literal: context.source, value });
      hasTrackedExact.add(this);
      anyExactLiteralsTracked = true;
      return value;
    });
    if (tracked > 0 && parsed !== null && typeof parsed === "object") {
      hasTrackedExact.add(parsed);
      anyExactLiteralsTracked = true;
    }
    return parsed;
  } catch (error) {
    if (error instanceof ModelError) throw error;
    if (error instanceof NumericLiteralError) throw new ModelError(502, error.code, error.message);
    throw new ModelError(502, "invalid_upstream_json", "Provider returned malformed JSON");
  }
}

export function parseProviderJson(source: string): unknown {
  return parseExactJson(source, true, providerBudget);
}

export function stringifyExact(value: unknown): string {
  const needsExact =
    anyExactLiteralsTracked &&
    value !== null &&
    typeof value === "object" &&
    hasTrackedExact.has(value);
  const serialized = needsExact
    ? JSON.stringify(value, function (this: object, key, current: unknown) {
        const literal = typeof current === "number" ? numberLiteral(this, key) : undefined;
        return literal === undefined ? current : rawJson(literal);
      })
    : JSON.stringify(value);
  if (serialized === undefined) throw new TypeError("Expected a JSON value");
  return serialized;
}

export function exactInteger(parent: Record<string, unknown>, key: string): string | undefined {
  const literal = numberLiteral(parent, key);
  if (!literal) return undefined;
  const value = normalizedProviderNumber(literal);
  if (value.negative || value.exponent < 0 || value.digits.length + value.exponent > 38) {
    throw new ModelError(
      502,
      "invalid_upstream_usage",
      "Usage must be a nonnegative 38-digit integer",
    );
  }
  return value.digits + "0".repeat(value.exponent);
}

export function copyExact<T extends object>(source: object, target: T): T {
  if (!anyExactLiteralsTracked || !hasTrackedExact.has(source)) return target;
  hasTrackedExact.add(target);
  const fields = numericLiterals.get(source);
  if (fields) {
    const copied = new Map<string, { literal: string; value: number }>();
    for (const [key, entry] of fields) {
      if (
        Object.is(entry.value, Reflect.get(source, key)) &&
        Object.is(entry.value, Reflect.get(target, key))
      ) {
        copied.set(key, entry);
      }
    }
    if (copied.size) {
      numericLiterals.set(target, copied);
      hasTrackedExact.add(target);
    }
  }
  return target;
}

export function parseClientJson(source: string, preserveMeteringIntegers = false): unknown {
  try {
    return parseExactJson(source, preserveMeteringIntegers, clientBudget);
  } catch {
    throw new ModelError(
      400,
      "invalid_request",
      "Request JSON is malformed or exceeds protocol limits",
    );
  }
}
