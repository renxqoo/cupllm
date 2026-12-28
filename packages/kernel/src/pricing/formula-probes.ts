import type { AttrValue, Operation, Usage } from "@gateway/ai/values";
import type { CompiledFormulaSpec } from "./formula-ast.ts";
import { evaluateCompiledFormula, subRational } from "./formula-eval.ts";
import { formatDecimalRational, parseDecimalToRational, reduceRational } from "./rational.ts";
import type {
  ExactRational,
  FormulaRuntimeContext,
  SnapshotReservationMeasurement,
} from "./types.ts";

export type FormulaProbeCase = {
  readonly label: string;
  readonly usage: Usage;
  readonly measurement: SnapshotReservationMeasurement;
  readonly outputBound: number;
  readonly attrs?: Readonly<Record<string, AttrValue>> | undefined;
  readonly requestMetrics?: Readonly<Record<string, string>> | undefined;
  readonly customMetrics?: Readonly<Record<string, string>> | undefined;
};

export type EvaluateBaselineSupplierFn = (input: {
  readonly usage: Usage;
  readonly measurement: SnapshotReservationMeasurement;
  readonly outputBound: number;
  readonly attrs?: Readonly<Record<string, AttrValue>> | undefined;
}) => {
  readonly actualMajor: ExactRational;
  readonly reserveMajor: ExactRational;
  readonly actualAtomsInCustomerCurrency: bigint;
} | null;

export function buildDefaultProbes(input: {
  readonly compiled: CompiledFormulaSpec;
  readonly operation: Operation | "*";
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}): FormulaProbeCase[] {
  const { compiled, operation, contextWindow, maxOutputTokens } = input;
  const reqCustom: Record<string, string> = {};
  const resCustomMid: Record<string, string> = {};
  const resCustomMax: Record<string, string> = {};
  for (const ext of compiled.customExtractors) {
    if (ext.source === "request") {
      reqCustom[ext.name] = ext.default_value ?? "1";
    } else {
      resCustomMid[ext.name] = ext.default_value ?? "1";
      resCustomMax[ext.name] = ext.ceiling ?? "1";
    }
  }
  const baseCustom = { ...reqCustom, ...resCustomMid };
  const maxCustom = { ...reqCustom, ...resCustomMax };

  if (operation === "images" || operation === "image_edits") {
    return [
      {
        label: "1x 1024x1024 standard (steps=20)",
        usage: { images: "1", requests: "1", image_output_tokens: "1024" },
        measurement: {
          images: 1,
          requestMetrics: { n: "1", width: "1024", height: "1024", megapixels: "1", steps: "20" },
          customMetrics: baseCustom,
          attrs: { size: "1024x1024", quality: "standard" },
        },
        outputBound: 0,
        attrs: { size: "1024x1024", quality: "standard" },
        requestMetrics: { n: "1", width: "1024", height: "1024", megapixels: "1", steps: "20" },
        customMetrics: baseCustom,
      },
      {
        label: "2x 2048x1024 hd (steps=50)",
        usage: { images: "2", requests: "1", image_output_tokens: "4096" },
        measurement: {
          images: 2,
          requestMetrics: { n: "2", width: "2048", height: "1024", megapixels: "2", steps: "50" },
          customMetrics: maxCustom,
          attrs: { size: "2048x1024", quality: "hd" },
        },
        outputBound: 0,
        attrs: { size: "2048x1024", quality: "hd" },
        requestMetrics: { n: "2", width: "2048", height: "1024", megapixels: "2", steps: "50" },
        customMetrics: maxCustom,
      },
    ];
  }
  if (operation === "videos") {
    return [
      {
        label: "5s 720p (no audio)",
        usage: { video_seconds: "5", requests: "1" },
        measurement: {
          durationSeconds: { video_seconds: "5" },
          requestMetrics: { n: "1", seconds: "5", fps: "24" },
          customMetrics: baseCustom,
          attrs: { resolution: "720p", has_audio: false },
        },
        outputBound: 0,
        attrs: { resolution: "720p", has_audio: false },
        requestMetrics: { n: "1", seconds: "5", fps: "24" },
        customMetrics: baseCustom,
      },
      {
        label: "10s 1080p (with audio)",
        usage: { video_seconds: "10", requests: "1" },
        measurement: {
          durationSeconds: { video_seconds: "10" },
          requestMetrics: { n: "1", seconds: "10", fps: "30" },
          customMetrics: maxCustom,
          attrs: { resolution: "1080p", has_audio: true },
        },
        outputBound: 0,
        attrs: { resolution: "1080p", has_audio: true },
        requestMetrics: { n: "1", seconds: "10", fps: "30" },
        customMetrics: maxCustom,
      },
    ];
  }
  if (
    operation === "speech" ||
    operation === "transcription" ||
    operation === "translation" ||
    operation === "music"
  ) {
    return [
      {
        label: "Short audio / 1K chars",
        usage: { characters: "1000", audio_seconds: "6", music_ms: "30000", requests: "1" },
        measurement: {
          inputCharacters: "1000",
          durationSeconds: { audio_seconds: "6" },
          durationMs: { music_ms: 30_000 },
          customMetrics: baseCustom,
        },
        outputBound: 0,
        customMetrics: baseCustom,
      },
      {
        label: "Long audio / 10K chars",
        usage: { characters: "10000", audio_seconds: "65", music_ms: "120000", requests: "1" },
        measurement: {
          inputCharacters: "10000",
          durationSeconds: { audio_seconds: "65" },
          durationMs: { music_ms: 120_000 },
          customMetrics: maxCustom,
        },
        outputBound: 0,
        customMetrics: maxCustom,
      },
    ];
  }

  const smallOut = Math.min(256, maxOutputTokens);
  const medIn = Math.min(10_000, contextWindow);
  const medOut = Math.min(2_000, maxOutputTokens);
  const largeIn = Math.min(Math.max(128_001, Math.floor(contextWindow / 2)), contextWindow);
  const probes: FormulaProbeCase[] = [
    {
      label: "Zero usage",
      usage: { input_tokens: "0", output_tokens: "0", requests: "1" },
      measurement: { estimatedInputTokens: 1, customMetrics: baseCustom },
      outputBound: 1,
      customMetrics: baseCustom,
    },
    {
      label: `Small (1K in / ${smallOut} out)`,
      usage: { input_tokens: "1000", output_tokens: String(smallOut), requests: "1" },
      measurement: { estimatedInputTokens: 1000, customMetrics: baseCustom },
      outputBound: smallOut,
      customMetrics: baseCustom,
    },
    {
      label: `Medium (${medIn} in / ${medOut} out)`,
      usage: { input_tokens: String(medIn), output_tokens: String(medOut), requests: "1" },
      measurement: { estimatedInputTokens: medIn, customMetrics: baseCustom },
      outputBound: medOut,
      customMetrics: baseCustom,
    },
    {
      label: `Output heavy (1 in / ${maxOutputTokens} out)`,
      usage: { input_tokens: "1", output_tokens: String(maxOutputTokens), requests: "1" },
      measurement: { estimatedInputTokens: 1, customMetrics: baseCustom },
      outputBound: maxOutputTokens,
      customMetrics: baseCustom,
    },
    {
      label: `Max bounds (${contextWindow} in / ${maxOutputTokens} out)`,
      usage: {
        input_tokens: String(contextWindow),
        output_tokens: String(maxOutputTokens),
        requests: "1",
      },
      measurement: { estimatedInputTokens: contextWindow, customMetrics: maxCustom },
      outputBound: maxOutputTokens,
      customMetrics: maxCustom,
    },
  ];
  if (largeIn > medIn && largeIn < contextWindow) {
    probes.splice(3, 0, {
      label: `Large (${largeIn} in / ${medOut} out)`,
      usage: { input_tokens: String(largeIn), output_tokens: String(medOut), requests: "1" },
      measurement: { estimatedInputTokens: largeIn, customMetrics: baseCustom },
      outputBound: medOut,
      customMetrics: baseCustom,
    });
  }
  return probes;
}

export function deriveFormulaDisplayRates(input: {
  readonly formula: CompiledFormulaSpec;
  readonly runtimeContext?: FormulaRuntimeContext | undefined;
  readonly evaluateBaselineSupplier?: EvaluateBaselineSupplierFn | undefined;
}): { readonly prompt: string | null; readonly completion: string | null } {
  const summary = input.formula.raw.display_summary;
  const parseDisplay = (raw: string | undefined): string | null => {
    if (!raw || !/^(0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(raw.trim())) return null;
    const perM = parseDecimalToRational(raw.trim());
    const perTok = reduceRational(perM.numerator, perM.denominator * 1_000_000n);
    return formatDecimalRational(perTok);
  };
  if (summary && (summary.prompt !== undefined || summary.completion !== undefined)) {
    return {
      prompt: parseDisplay(summary.prompt),
      completion: parseDisplay(summary.completion),
    };
  }
  const refs = input.formula.expr.referencedDimensions;
  const usesText =
    input.formula.usesSupplierCost ||
    refs.includes("input_tokens") ||
    refs.includes("output_tokens");
  if (!usesText) return { prompt: null, completion: null };

  const evalAt = (inTok: number, outTok: number): ExactRational | null => {
    const usage: Usage = {
      input_tokens: String(inTok),
      output_tokens: String(outTok),
      requests: "1",
    };
    const sup = input.formula.usesSupplierCost
      ? input.evaluateBaselineSupplier?.({
          usage,
          measurement: { estimatedInputTokens: 1 },
          outputBound: 0,
        })
      : null;
    if (input.formula.usesSupplierCost && !sup) return null;
    try {
      return evaluateCompiledFormula(input.formula.expr, {
        usage,
        runtimeContext: input.runtimeContext,
        supplierCostMajor: sup?.actualMajor,
        estimatedInputTokens: Math.max(1, inTok),
        outputBound: Math.max(1, outTok),
      }).totalMajor;
    } catch {
      return null;
    }
  };
  const base = evalAt(0, 0);
  const p1m = evalAt(1_000_000, 0);
  const c1m = evalAt(0, 1_000_000);
  if (!base || !p1m || !c1m) return { prompt: null, completion: null };
  const pDelta = subRational(p1m, base);
  const cDelta = subRational(c1m, base);
  const pPerTok =
    pDelta.numerator > 0n
      ? formatDecimalRational(reduceRational(pDelta.numerator, pDelta.denominator * 1_000_000n))
      : null;
  const cPerTok =
    cDelta.numerator > 0n
      ? formatDecimalRational(reduceRational(cDelta.numerator, cDelta.denominator * 1_000_000n))
      : null;
  return { prompt: pPerTok, completion: cPerTok };
}
