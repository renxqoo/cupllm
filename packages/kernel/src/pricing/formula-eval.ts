import { usageDimension } from "./text-dimensions.ts";
import type { AttrValue, Usage } from "@gateway/ai/values";
import { DomainError } from "../errors.ts";
import { currencyDecimals, type CurrencyDecimalsMap } from "../money.ts";
import {
  addRational,
  compareRational,
  formatDecimalRational,
  isDecimalString,
  multiplyRational,
  parseDecimalToRational,
  reduceRational,
  UNIT_RATIONAL,
  ZERO_RATIONAL,
} from "./rational.ts";
import type { CompiledFormulaExpr, FormulaExpr } from "./formula-ast.ts";
import type { ExactRational, FormulaRuntimeContext } from "./types.ts";

export type FormulaTermValue = {
  readonly name: string;
  readonly value: ExactRational;
};

export type FormulaEvalEnv = {
  readonly usage: Usage;
  readonly inputCharacters?: string | undefined;
  readonly requestMetrics?: Readonly<Record<string, string>> | undefined;
  readonly customMetrics?: Readonly<Record<string, string>> | undefined;
  readonly attrs?: Readonly<Record<string, AttrValue>> | undefined;
  readonly runtimeContext?: FormulaRuntimeContext | undefined;
  readonly supplierCostMajor?: ExactRational | undefined;
  readonly estimatedInputTokens?: number | undefined;
  readonly outputBound?: number | undefined;
};

type ScalarValue = ExactRational | boolean | string;

const EMPTY_LOCALS: readonly ScalarValue[] = Object.freeze([]);
const EMPTY_TERMS: readonly FormulaTermValue[] = Object.freeze([]);
const MAX_FORMULA_RATIONAL_COMPONENT = 1n << 1024n;

export function assertFormulaRationalBound(r: ExactRational): ExactRational {
  const absNum = r.numerator < 0n ? -r.numerator : r.numerator;
  if (absNum > MAX_FORMULA_RATIONAL_COMPONENT || r.denominator > MAX_FORMULA_RATIONAL_COMPONENT) {
    throw new DomainError(
      "invalid_formula",
      "Formula intermediate value exceeds safe numeric bounds",
    );
  }
  return r;
}
const POW10_TABLE: readonly bigint[] = Array.from({ length: 19 }, (_, i) => 10n ** BigInt(i));
const POW10_TO_ATOMS: readonly ExactRational[] = POW10_TABLE.map((scale) => ({
  numerator: scale,
  denominator: 1n,
}));
const POW10_TO_MAJOR: readonly ExactRational[] = POW10_TABLE.map((scale) => ({
  numerator: 1n,
  denominator: scale,
}));

function pow10BigInt(exp: number): bigint {
  return exp >= 0 && exp < POW10_TABLE.length ? POW10_TABLE[exp]! : 10n ** BigInt(exp);
}

export function negRational(r: ExactRational): ExactRational {
  return r.numerator === 0n
    ? ZERO_RATIONAL
    : { numerator: -r.numerator, denominator: r.denominator };
}

export function subRational(a: ExactRational, b: ExactRational): ExactRational {
  return addRational(a, negRational(b));
}

export function divRationalByPositive(a: ExactRational, posDivisor: ExactRational): ExactRational {
  if (a.numerator === 0n) return ZERO_RATIONAL;
  return reduceRational(a.numerator * posDivisor.denominator, a.denominator * posDivisor.numerator);
}

export function ceilExactRational(r: ExactRational): ExactRational {
  if (r.denominator === 1n) return r;
  if (r.numerator >= 0n) {
    return { numerator: (r.numerator + r.denominator - 1n) / r.denominator, denominator: 1n };
  }
  const abs = -r.numerator;
  return { numerator: -(abs / r.denominator), denominator: 1n };
}

export function floorExactRational(r: ExactRational): ExactRational {
  if (r.denominator === 1n) return r;
  if (r.numerator >= 0n) {
    return { numerator: r.numerator / r.denominator, denominator: 1n };
  }
  const abs = -r.numerator;
  const q = abs / r.denominator;
  const rem = abs % r.denominator;
  return { numerator: rem === 0n ? -q : -(q + 1n), denominator: 1n };
}

export function ceilStepRational(x: ExactRational, step: ExactRational): ExactRational {
  if (x.numerator <= 0n) return ZERO_RATIONAL;
  const ratio = divRationalByPositive(x, step);
  const steps = ceilExactRational(ratio);
  return multiplyRational(steps, step);
}

export function formatSignedDecimalRational(r: ExactRational): string {
  if (r.numerator < 0n) {
    return `-${formatDecimalRational(negRational(r))}`;
  }
  return formatDecimalRational(r);
}

export function minR(a: ExactRational, b: ExactRational): ExactRational {
  return compareRational(a, b) <= 0 ? a : b;
}

export function maxR(a: ExactRational, b: ExactRational): ExactRational {
  return compareRational(a, b) >= 0 ? a : b;
}

function finiteNonNegNumberToRational(value: number): ExactRational {
  if (value === 0) return ZERO_RATIONAL;
  const raw = String(value);
  const match = /^([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(raw);
  if (!match) {
    throw new DomainError("invalid_formula_metric", `Invalid numeric attribute: ${raw}`);
  }
  const intDigits = match[1]!;
  const fracDigits = match[2] ?? "";
  const exp = match[3] ? Number.parseInt(match[3], 10) : 0;
  const combined = `${intDigits}${fracDigits}`.replace(/^0+/, "");
  if (combined.length === 0) return ZERO_RATIONAL;
  const digits = BigInt(combined);
  const exp10 = exp - fracDigits.length;
  if (exp10 >= 0) {
    return { numerator: digits * pow10BigInt(exp10), denominator: 1n };
  }
  return reduceRational(digits, pow10BigInt(-exp10));
}

export function parseQtyString(raw: string | undefined): ExactRational {
  if (raw === undefined || raw === "" || raw === "0") return ZERO_RATIONAL;
  if (/^[0-9]+$/.test(raw)) return { numerator: BigInt(raw), denominator: 1n };
  if (isDecimalString(raw)) return parseDecimalToRational(raw);
  throw new DomainError("invalid_formula_metric", `Invalid numeric formula metric: ${raw}`);
}

export function assertUnderCeiling(
  value: ExactRational,
  ceilingRaw: string | undefined,
  label: string,
): void {
  if (ceilingRaw !== undefined && compareRational(value, parseQtyString(ceilingRaw)) > 0) {
    throw new DomainError("billing_ceiling", `${label} exceeds reservation ceiling`);
  }
}

export function readAttrValue(
  attrs: Readonly<Record<string, AttrValue>> | undefined,
  key: string,
  expectedType: "number" | "boolean" | "string",
): ScalarValue {
  const raw = attrs && Object.hasOwn(attrs, key) ? attrs[key] : undefined;
  if (expectedType === "boolean") {
    if (typeof raw === "boolean") return raw;
    if (raw === "true" || raw === 1) return true;
    return false;
  }
  if (expectedType === "number") {
    if (typeof raw === "number") {
      if (Number.isFinite(raw) && raw >= 0) {
        return finiteNonNegNumberToRational(raw);
      }
      throw new DomainError(
        "invalid_formula_metric",
        `Invalid numeric attribute ${key}: ${String(raw)}`,
      );
    }
    if (typeof raw === "string") return parseQtyString(raw);
    return ZERO_RATIONAL;
  }
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return "";
}

export function readCtxString(ctx: FormulaRuntimeContext | undefined, key: string): string {
  if (!ctx) return "";
  if (key === "operation") return ctx.operation;
  if (key === "model") return ctx.model;
  if (key === "service_tier") return ctx.service_tier ?? "standard";
  if (key === "execution_mode") return ctx.execution_mode ?? "SYNC";
  return "";
}

function readReqMetric(env: FormulaEvalEnv, key: string): ExactRational {
  if (key === "est_input_tokens" && env.requestMetrics?.est_input_tokens === undefined) {
    return env.estimatedInputTokens !== undefined && env.estimatedInputTokens > 0
      ? { numerator: BigInt(Math.trunc(env.estimatedInputTokens)), denominator: 1n }
      : parseQtyString(env.usage.input_tokens);
  }
  if (key === "output_bound") {
    return env.outputBound !== undefined && env.outputBound >= 0
      ? { numerator: BigInt(Math.trunc(env.outputBound)), denominator: 1n }
      : parseQtyString(env.usage.output_tokens);
  }
  if (key === "n") {
    return env.requestMetrics?.n !== undefined
      ? parseQtyString(env.requestMetrics.n)
      : UNIT_RATIONAL;
  }
  return parseQtyString(env.requestMetrics?.[key]);
}

function readDimensionValue(env: FormulaEvalEnv, key: string): ExactRational {
  if (key === "requests") {
    return env.usage.requests !== undefined ? parseQtyString(env.usage.requests) : UNIT_RATIONAL;
  }
  if (key === "characters") {
    return parseQtyString(env.usage.characters ?? env.inputCharacters);
  }
  return parseQtyString(usageDimension(env.usage, key as keyof Usage));
}

function evalScalarExpr(
  expr: FormulaExpr,
  locals: readonly ScalarValue[],
  env: FormulaEvalEnv,
): ScalarValue {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "boolean":
      return expr.value;
    case "string":
      return expr.value;
    case "var": {
      if (expr.namespace === "local") return locals[expr.slot!]!;
      if (expr.namespace === "dim") return readDimensionValue(env, expr.key);
      if (expr.namespace === "req") return readReqMetric(env, expr.key);
      if (expr.namespace === "attrs") {
        return readAttrValue(env.attrs ?? env.runtimeContext?.attrs, expr.key, expr.type);
      }
      if (expr.namespace === "ctx") return readCtxString(env.runtimeContext, expr.key);
      if (expr.namespace === "custom") return parseQtyString(env.customMetrics?.[expr.key]);
      if (expr.namespace === "supplier") {
        if (!env.supplierCostMajor) {
          throw new DomainError(
            "tariff_unavailable",
            "Baseline supplier pricing snapshot is required for supplier_cost formula",
          );
        }
        return env.supplierCostMajor;
      }
      return ZERO_RATIONAL;
    }
    case "unary": {
      const v = evalScalarExpr(expr.arg, locals, env);
      if (expr.op === "-") return negRational(v as ExactRational);
      return !(v as boolean);
    }
    case "binary": {
      if (expr.op === "&&") {
        const l = evalScalarExpr(expr.left, locals, env) as boolean;
        return l ? (evalScalarExpr(expr.right, locals, env) as boolean) : false;
      }
      if (expr.op === "||") {
        const l = evalScalarExpr(expr.left, locals, env) as boolean;
        return l ? true : (evalScalarExpr(expr.right, locals, env) as boolean);
      }
      const l = evalScalarExpr(expr.left, locals, env);
      const r = evalScalarExpr(expr.right, locals, env);
      if (expr.op === "+")
        return assertFormulaRationalBound(addRational(l as ExactRational, r as ExactRational));
      if (expr.op === "-")
        return assertFormulaRationalBound(subRational(l as ExactRational, r as ExactRational));
      if (expr.op === "*")
        return assertFormulaRationalBound(multiplyRational(l as ExactRational, r as ExactRational));
      if (expr.op === "/")
        return assertFormulaRationalBound(
          divRationalByPositive(l as ExactRational, expr.constantDivisor!),
        );
      if (expr.op === "==" || expr.op === "!=") {
        const eq =
          expr.left.type === "number"
            ? compareRational(l as ExactRational, r as ExactRational) === 0
            : l === r;
        return expr.op === "==" ? eq : !eq;
      }
      const cmp = compareRational(l as ExactRational, r as ExactRational);
      if (expr.op === "<") return cmp < 0;
      if (expr.op === "<=") return cmp <= 0;
      if (expr.op === ">") return cmp > 0;
      return cmp >= 0;
    }
    case "if": {
      const c = evalScalarExpr(expr.cond, locals, env) as boolean;
      return evalScalarExpr(c ? expr.thenExpr : expr.elseExpr, locals, env);
    }
    case "call": {
      if (expr.fn === "in") {
        const target = evalScalarExpr(expr.args[0]!, locals, env);
        for (let i = 1; i < expr.args.length; i++) {
          const opt = evalScalarExpr(expr.args[i]!, locals, env);
          const eq =
            expr.args[0]!.type === "number"
              ? compareRational(target as ExactRational, opt as ExactRational) === 0
              : target === opt;
          if (eq) return true;
        }
        return false;
      }
      if (expr.fn === "min" || expr.fn === "max") {
        let acc = evalScalarExpr(expr.args[0]!, locals, env) as ExactRational;
        for (let i = 1; i < expr.args.length; i++) {
          const cur = evalScalarExpr(expr.args[i]!, locals, env) as ExactRational;
          acc = expr.fn === "min" ? minR(acc, cur) : maxR(acc, cur);
        }
        return acc;
      }
      if (expr.fn === "clamp") {
        const x = evalScalarExpr(expr.args[0]!, locals, env) as ExactRational;
        const lo = evalScalarExpr(expr.args[1]!, locals, env) as ExactRational;
        const hi = evalScalarExpr(expr.args[2]!, locals, env) as ExactRational;
        return minR(maxR(x, lo), hi);
      }
      if (expr.fn === "ceil") {
        return ceilExactRational(evalScalarExpr(expr.args[0]!, locals, env) as ExactRational);
      }
      if (expr.fn === "floor") {
        return floorExactRational(evalScalarExpr(expr.args[0]!, locals, env) as ExactRational);
      }
      return ceilStepRational(
        evalScalarExpr(expr.args[0]!, locals, env) as ExactRational,
        expr.constantStep!,
      );
    }
  }
}

export function evaluateCompiledFormula(
  compiled: CompiledFormulaExpr,
  env: FormulaEvalEnv,
  collectTerms = false,
): { readonly totalMajor: ExactRational; readonly terms: readonly FormulaTermValue[] } {
  const stmts = compiled.statements;
  const locals: ScalarValue[] = compiled.localCount > 0 ? [] : (EMPTY_LOCALS as ScalarValue[]);
  const terms: FormulaTermValue[] | null = collectTerms ? [] : null;
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]!;
    const val = evalScalarExpr(stmt.expr, locals, env);
    locals[i] = val;
    if (terms !== null && stmt.type === "number" && stmt.name !== "total") {
      terms.push({ name: stmt.name, value: val as ExactRational });
    }
  }
  const totalMajor = evalScalarExpr(compiled.result, locals, env) as ExactRational;
  if (totalMajor.numerator < 0n) {
    throw new DomainError("invalid_formula", "Formula evaluated to a negative cost");
  }
  return { totalMajor, terms: terms ?? EMPTY_TERMS };
}

export function scaleMajorRationalToAtoms(
  major: ExactRational,
  currency: string,
  decimalsOverride?: number,
  decimalsMap?: CurrencyDecimalsMap,
): ExactRational {
  const decimals = decimalsOverride ?? currencyDecimals(currency, decimalsMap);
  const factor =
    decimals >= 0 && decimals < POW10_TO_ATOMS.length
      ? POW10_TO_ATOMS[decimals]!
      : { numerator: 10n ** BigInt(decimals), denominator: 1n };
  return multiplyRational(major, factor);
}

export function scaleAtomsToMajorRational(
  atoms: ExactRational,
  currency: string,
  decimalsOverride?: number,
  decimalsMap?: CurrencyDecimalsMap,
): ExactRational {
  const decimals = decimalsOverride ?? currencyDecimals(currency, decimalsMap);
  const factor =
    decimals >= 0 && decimals < POW10_TO_MAJOR.length
      ? POW10_TO_MAJOR[decimals]!
      : { numerator: 1n, denominator: 10n ** BigInt(decimals) };
  return multiplyRational(atoms, factor);
}
