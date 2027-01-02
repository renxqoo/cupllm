import type { Operation } from "@gateway/ai/values";
import { currencyDecimals, type CurrencyDecimalsMap } from "../money.ts";
import { fillCeilings, formulaTokenDimensions } from "./ceilings.ts";
import { compileFormulaSpec, type CompiledFormulaSpec } from "./formula-ast.ts";
import {
  assertUnderCeiling,
  evaluateCompiledFormula,
  formatSignedDecimalRational,
  parseQtyString,
  scaleMajorRationalToAtoms,
} from "./formula-eval.ts";
import { evaluateFormulaReservationMajor } from "./formula-interval.ts";
import {
  buildDefaultProbes,
  deriveFormulaDisplayRates,
  type EvaluateBaselineSupplierFn,
  type FormulaProbeCase,
} from "./formula-probes.ts";
import { evaluateMargin } from "./margin.ts";
import { ceilRational, compareRational, ZERO_RATIONAL } from "./rational.ts";
import type {
  FormulaGuardrailCheck,
  FormulaPreviewResult,
  FormulaPreviewSample,
  FormulaRuntimeContext,
  FormulaSpec,
  PricingSide,
  RateCard,
} from "./types.ts";

export function previewAndValidateFormula(input: {
  readonly spec: FormulaSpec;
  readonly side: PricingSide;
  readonly currency: string;
  readonly operation: Operation | "*";
  readonly modelPublicId?: string | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly ceilings?: RateCard["ceilings"] | undefined;
  readonly currencyDecimalsMap?: CurrencyDecimalsMap | undefined;
  readonly evaluateBaselineSupplier?: EvaluateBaselineSupplierFn | undefined;
  readonly customProbes?: readonly FormulaProbeCase[] | undefined;
}): FormulaPreviewResult {
  const errors: string[] = [];
  let compiled: CompiledFormulaSpec;
  try {
    compiled = compileFormulaSpec(input.spec, input.side);
    for (const { name, default_value, ceiling } of compiled.customExtractors) {
      if (default_value !== undefined)
        assertUnderCeiling(parseQtyString(default_value), ceiling, `Default value for ${name}`);
    }
  } catch (error) {
    return {
      valid: false,
      errors: [error instanceof Error ? error.message : String(error)],
      uses_supplier_cost: false,
      referenced_dimensions: [],
      referenced_request_metrics: [],
      referenced_attrs: [],
      referenced_custom: [],
      checks: [
        {
          id: "compile",
          ok: false,
          message: error instanceof Error ? error.message : "Formula compilation failed",
        },
      ],
      samples: [],
      display_rates: { prompt: null, completion: null },
    };
  }

  const ctxWindow = Math.max(1, input.contextWindow ?? 128_000);
  const maxOut = Math.max(1, input.maxOutputTokens ?? 16_384);
  const decimals = currencyDecimals(input.currency, input.currencyDecimalsMap);
  const configured = input.ceilings ?? {};
  const ceilings = fillCeilings(configured, formulaTokenDimensions(configured), {
    contextWindow: ctxWindow,
    maxOutputTokens: maxOut,
  });
  const runtimeContext: FormulaRuntimeContext = {
    model: input.modelPublicId ?? "*",
    operation: input.operation === "*" ? "chat" : input.operation,
    service_tier: "standard",
    execution_mode: "SYNC",
  };
  const probes =
    input.customProbes && input.customProbes.length > 0
      ? input.customProbes
      : buildDefaultProbes({
          compiled,
          operation: input.operation,
          contextWindow: ctxWindow,
          maxOutputTokens: maxOut,
        });

  const checks: FormulaGuardrailCheck[] = [
    { id: "compile", ok: true, message: "Formula compiled and passed static type checks" },
  ];
  const samples: FormulaPreviewSample[] = [];
  let nonNegOk = true;
  let reserveSoundOk = true;
  let marginOk = true;
  let missingSupplier = false;

  for (const probe of probes) {
    const probeCtx: FormulaRuntimeContext = probe.attrs
      ? { ...runtimeContext, attrs: { ...probe.attrs } }
      : runtimeContext;
    const sup = input.evaluateBaselineSupplier?.({
      usage: probe.usage,
      measurement: probe.measurement,
      outputBound: probe.outputBound,
      attrs: probe.attrs,
    });
    if (compiled.usesSupplierCost && !sup) {
      missingSupplier = true;
      continue;
    }
    try {
      const actualEval = evaluateCompiledFormula(
        compiled.expr,
        {
          usage: probe.usage,
          inputCharacters: probe.measurement.inputCharacters,
          requestMetrics: probe.requestMetrics ?? probe.measurement.requestMetrics,
          customMetrics: probe.customMetrics ?? probe.measurement.customMetrics,
          attrs: probe.attrs ?? probe.measurement.attrs,
          runtimeContext: probeCtx,
          supplierCostMajor: sup?.actualMajor,
          estimatedInputTokens: probe.measurement.estimatedInputTokens,
          outputBound: probe.outputBound,
        },
        true,
      );
      const actualAtoms = ceilRational(
        scaleMajorRationalToAtoms(actualEval.totalMajor, input.currency, decimals),
      );
      const reserveMajor = evaluateFormulaReservationMajor({
        formula: compiled,
        ceilings,
        measurement: probe.measurement,
        outputBound: probe.outputBound,
        runtimeContext: probeCtx,
        supplierReserveMajor: sup?.reserveMajor,
      });
      if (reserveMajor.numerator < 0n) {
        nonNegOk = false;
        errors.push(`Probe '${probe.label}' produced negative reservation`);
      }
      const reserveAtoms = ceilRational(
        scaleMajorRationalToAtoms(
          reserveMajor.numerator < 0n ? ZERO_RATIONAL : reserveMajor,
          input.currency,
          decimals,
        ),
      );
      if (reserveAtoms < actualAtoms) {
        reserveSoundOk = false;
        errors.push(
          `Probe '${probe.label}' under-reserved (${reserveAtoms} < actual ${actualAtoms})`,
        );
      }
      let marginAtoms: string | null = null;
      let marginBps: string | null = null;
      if (sup && input.side === "CUSTOMER") {
        const m = evaluateMargin({
          customerCurrency: input.currency,
          customerAtoms: actualAtoms,
          supplierCurrency: input.currency,
          supplierAtoms: sup.actualAtomsInCustomerCurrency,
          ...(input.currencyDecimalsMap !== undefined
            ? { decimalsMap: input.currencyDecimalsMap }
            : {}),
          policy: { allow_negative_margin: false },
        });
        marginAtoms = m.gross_margin_atoms !== null ? m.gross_margin_atoms.toString() : null;
        marginBps = m.margin_bps !== null ? m.margin_bps.toString() : null;
        if (m.comparable && m.is_negative_margin) {
          marginOk = false;
        }
      }
      samples.push({
        label: probe.label,
        actual_atoms: actualAtoms.toString(),
        reserve_atoms: reserveAtoms.toString(),
        supplier_atoms: sup ? sup.actualAtomsInCustomerCurrency.toString() : null,
        gross_margin_atoms: marginAtoms,
        margin_bps: marginBps,
        terms: actualEval.terms.map((t) => ({
          name: t.name,
          amount_major: formatSignedDecimalRational(t.value),
        })),
      });
    } catch (error) {
      nonNegOk = false;
      errors.push(
        `Probe '${probe.label}' failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (missingSupplier) {
    errors.push("Baseline SUPPLIER price is required when formula references supplier_cost");
    checks.push({
      id: "baseline_supplier",
      ok: false,
      message:
        "Formula references supplier_cost, but no baseline supplier rate card is configured for this model",
    });
  }

  let monotoneOk = true;
  if (!missingSupplier) {
    const outPoints = [0, 128, 1024, Math.min(8192, maxOut), maxOut].filter(
      (v, i, arr) => v >= 0 && arr.indexOf(v) === i,
    );
    outPoints.sort((a, b) => a - b);
    let prevRes = ZERO_RATIONAL;
    for (let i = 0; i < outPoints.length; i++) {
      const bound = outPoints[i]!;
      const sup = compiled.usesSupplierCost
        ? input.evaluateBaselineSupplier?.({
            usage: { input_tokens: "1000", output_tokens: String(bound) },
            measurement: { estimatedInputTokens: 1000 },
            outputBound: bound,
          })
        : null;
      try {
        const resMajor = evaluateFormulaReservationMajor({
          formula: compiled,
          ceilings,
          measurement: { estimatedInputTokens: 1000 },
          outputBound: bound,
          runtimeContext,
          supplierReserveMajor: sup?.reserveMajor,
        });
        if (i > 0 && compareRational(resMajor, prevRes) < 0) {
          monotoneOk = false;
          errors.push(`Reservation decreased between outputBound ${outPoints[i - 1]} and ${bound}`);
          break;
        }
        prevRes = resMajor;
      } catch (error) {
        monotoneOk = false;
        errors.push(
          `Monotonicity check failed at outputBound ${bound}: ${error instanceof Error ? error.message : String(error)}`,
        );
        break;
      }
    }
  }

  checks.push({
    id: "non_negative",
    ok: nonNegOk,
    message: nonNegOk
      ? "All probe evaluations are non-negative"
      : "One or more probes failed or produced a negative cost",
  });
  checks.push({
    id: "reserve_soundness",
    ok: reserveSoundOk,
    message: reserveSoundOk
      ? "Reservation upper bound covers actual cost on all probes"
      : "One or more probes under-reserved relative to actual cost",
  });
  checks.push({
    id: "output_monotonicity",
    ok: monotoneOk,
    message: monotoneOk
      ? "Reservation is monotonically non-decreasing with outputBound"
      : "Reservation decreased as outputBound increased",
  });
  if (input.side === "CUSTOMER" && samples.some((s) => s.supplier_atoms !== null)) {
    checks.push({
      id: "margin_positive",
      ok: marginOk,
      message: marginOk
        ? "Gross margin is non-negative on all probes"
        : "One or more probes have negative gross margin (explicit override required to publish)",
    });
  }

  const displayRates = missingSupplier
    ? { prompt: null, completion: null }
    : deriveFormulaDisplayRates({
        formula: compiled,
        runtimeContext,
        evaluateBaselineSupplier: input.evaluateBaselineSupplier,
      });

  return {
    valid: errors.length === 0,
    errors,
    uses_supplier_cost: compiled.usesSupplierCost,
    referenced_dimensions: compiled.expr.referencedDimensions,
    referenced_request_metrics: compiled.expr.referencedRequestMetrics,
    referenced_attrs: compiled.expr.referencedAttrs,
    referenced_custom: compiled.expr.referencedCustom,
    checks,
    samples,
    display_rates: displayRates,
  };
}
