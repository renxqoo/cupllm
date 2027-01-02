import { estimateTokensFromPlaintext, type PlaintextStats } from "@gateway/ai";
import { isConversationalOperation, type Usage } from "@gateway/ai/values";
import type { CatalogModel } from "../snapshot.ts";
import type { AdmittedRequest, DecodedInferenceRequest, DeliveredOutputEvidence } from "./types.ts";

export type { DeliveredOutputEvidence } from "./types.ts";

const DEFAULT_TOOL_CALLS = 100;
const MAX_QUANTITY = BigInt(Number.MAX_SAFE_INTEGER);
export const PLAUSIBLE_DELIVERED_MULTIPLIER = 2n;
export const PLAUSIBLE_DELIVERED_SLACK = 32n;
const INPUT_DETAILS = [
  "image_input_tokens",
  "audio_input_tokens",
  "video_input_tokens",
  "cached_input_tokens",
  "cache_write_tokens",
  "cache_write_5m_tokens",
  "cache_write_1h_tokens",
  "cache_write_12h_tokens",
] as const;

export type UsageLimits = {
  readonly requestedOutput: bigint;
  readonly modelOutput: bigint;
  readonly input: bigint;
  readonly estimatedInput: bigint;
  readonly hasHostedTools?: boolean | undefined;
  readonly allowsHiddenReasoning?: boolean | undefined;
};

export type AcceptedUsage = {
  readonly usage: Usage;
  readonly conflict?: string | undefined;
  readonly reported?: Usage | undefined;
};

function toSafeNonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function toSafeNonNegativeCeil(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : 0;
}

function parseQuantity(raw: string | undefined): bigint {
  if (!raw) return 0n;
  const len = raw.length;
  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(i);
    if (code < 48 || code > 57) return 0n;
  }
  return BigInt(raw);
}

export function recordedQuantity(raw: string | undefined): bigint {
  const quantity = parseQuantity(raw);
  return quantity > MAX_QUANTITY ? 0n : quantity;
}

export function requestedOutputLimit(
  { effectiveOutputBound }: Pick<AdmittedRequest, "effectiveOutputBound">,
  { candidates }: Pick<DecodedInferenceRequest, "candidates">,
): number | undefined {
  return effectiveOutputBound === "ceiling" ? undefined : effectiveOutputBound * candidates;
}

export function estimateDeliveredOutput(
  { asciiChars, nonAsciiChars, chunks }: PlaintextStats,
  outputLimit: number | undefined,
): number {
  if (chunks === 0) return 0;
  const estimated = estimateTokensFromPlaintext(asciiChars, nonAsciiChars);
  return outputLimit === undefined ? estimated : Math.min(estimated, outputLimit);
}

export function measureDeliveredOutput(
  target: PlaintextStats,
  observed?: PlaintextStats,
  hasNonTextOutput = false,
): DeliveredOutputEvidence {
  const estimated =
    target.chunks === 0
      ? 0
      : toSafeNonNegativeInt(estimateTokensFromPlaintext(target.asciiChars, target.nonAsciiChars));
  const observedEstimated =
    observed && observed.chunks > 0
      ? toSafeNonNegativeInt(
          estimateTokensFromPlaintext(observed.asciiChars, observed.nonAsciiChars),
        )
      : 0;
  const upperBound = Math.max(
    estimated,
    observedEstimated,
    toSafeNonNegativeCeil(target.reservedTokens),
    observed ? toSafeNonNegativeCeil(observed.reservedTokens) : 0,
  );
  return {
    estimated,
    upperBound,
    ...(hasNonTextOutput ? { hasNonTextOutput: true } : {}),
  };
}

export function plausibleDeliveredOutputLimit(upperBound: number): bigint {
  const safe = BigInt(toSafeNonNegativeInt(upperBound));
  return safe * PLAUSIBLE_DELIVERED_MULTIPLIER + PLAUSIBLE_DELIVERED_SLACK;
}

function totalMediaInput(usage: Usage): bigint {
  return (
    parseQuantity(usage.image_input_tokens) +
    parseQuantity(usage.audio_input_tokens) +
    parseQuantity(usage.video_input_tokens)
  );
}

function totalMediaOutput(usage: Usage): bigint {
  return parseQuantity(usage.audio_output_tokens) + parseQuantity(usage.image_output_tokens);
}

function clampOutputUsage(accepted: Usage, estimatedTokens: number, limit: bigint): Usage {
  const estimated = BigInt(toSafeNonNegativeInt(estimatedTokens));
  const bounded = estimated < limit ? estimated : limit;
  const clamped: Usage = { ...accepted, output_tokens: bounded.toString() };
  delete clamped.audio_output_tokens;
  delete clamped.image_output_tokens;
  delete clamped.reasoning_tokens;
  return clamped;
}

export function resolveUsageLimits(
  admitted: Pick<AdmittedRequest, "effectiveOutputBound">,
  decoded: Pick<
    DecodedInferenceRequest,
    "operation" | "candidates" | "estimatedInputTokens" | "reservationMeasurement"
  >,
  model: Pick<CatalogModel, "contextWindow" | "maxOutputTokens">,
  options?: { readonly allowsHiddenReasoning?: boolean | undefined },
): UsageLimits | null {
  if (!isConversationalOperation(decoded.operation)) return null;
  const { authorizedHostedTools, maxTotalToolCalls } = decoded.reservationMeasurement;
  const hasHostedTools = Boolean(authorizedHostedTools?.size);
  const turns = hasHostedTools ? 1 + (maxTotalToolCalls ?? DEFAULT_TOOL_CALLS) : 1;
  const modelOutput = model.maxOutputTokens * decoded.candidates;
  return {
    requestedOutput: BigInt(requestedOutputLimit(admitted, decoded) ?? modelOutput),
    modelOutput: BigInt(modelOutput),
    input: BigInt(model.contextWindow) * BigInt(turns),
    estimatedInput: BigInt(decoded.estimatedInputTokens),
    ...(hasHostedTools ? { hasHostedTools: true } : {}),
    ...(options?.allowsHiddenReasoning ? { allowsHiddenReasoning: true } : {}),
  };
}

export function totalInput(usage: Usage): bigint {
  const {
    cache_write_tokens: writes,
    cache_write_5m_tokens: writes5m,
    cache_write_1h_tokens: writes1h,
    cache_write_12h_tokens: writes12h,
  } = usage;
  const partitioned = parseQuantity(writes5m) + parseQuantity(writes1h) + parseQuantity(writes12h);
  const total = parseQuantity(writes);
  return (
    parseQuantity(usage.input_tokens) +
    parseQuantity(usage.cached_input_tokens) +
    (total > partitioned ? total : partitioned)
  );
}

export function acceptUsage(
  usage: Usage,
  limits: UsageLimits | null,
  estimateOutput: (() => number) | undefined,
  deliveredOutput?: (() => DeliveredOutputEvidence) | undefined,
): AcceptedUsage {
  if (!limits) return { usage };
  const conflicts: string[] = [];
  let accepted = usage;
  const mediaInput = totalMediaInput(usage);
  const input = totalInput(usage);
  if (
    input > limits.input ||
    mediaInput > limits.input ||
    (usage.input_tokens !== undefined && mediaInput > input)
  ) {
    conflicts.push("input exceeds the context window");
    const fallback = limits.estimatedInput < limits.input ? limits.estimatedInput : limits.input;
    accepted = { ...accepted, input_tokens: fallback.toString() };
    for (const dimension of INPUT_DETAILS) delete accepted[dimension];
  }
  const output = parseQuantity(usage.output_tokens);
  const mediaOutput = totalMediaOutput(usage);
  if (
    output > limits.modelOutput ||
    mediaOutput > limits.modelOutput ||
    (usage.output_tokens !== undefined && mediaOutput > output)
  ) {
    conflicts.push("output exceeds the model limit");
    const delivered = deliveredOutput?.();
    accepted = delivered
      ? clampOutputUsage(accepted, delivered.estimated, limits.modelOutput)
      : clampOutputUsage(accepted, estimateOutput?.() ?? 0, limits.requestedOutput);
  } else {
    const overRequest = output > limits.requestedOutput || mediaOutput > limits.requestedOutput;
    const delivered =
      !limits.hasHostedTools && (overRequest || mediaOutput > 0n) ? deliveredOutput?.() : undefined;
    const textOnly = delivered && !delivered.hasNonTextOutput;
    if (overRequest) {
      const hidden = limits.allowsHiddenReasoning ? parseQuantity(usage.reasoning_tokens) : 0n;
      if (
        textOnly &&
        (output - hidden > plausibleDeliveredOutputLimit(delivered.upperBound) ||
          mediaOutput > limits.requestedOutput)
      ) {
        conflicts.push("output exceeds the requested limit and delivered estimate");
        accepted = clampOutputUsage(accepted, delivered.estimated, limits.modelOutput);
      } else {
        conflicts.push("output exceeds the requested limit");
      }
    }
    if (
      textOnly &&
      mediaOutput > 0n &&
      (accepted.audio_output_tokens || accepted.image_output_tokens)
    ) {
      conflicts.push("media output tokens reported without non-text output");
      accepted = { ...accepted };
      delete accepted.audio_output_tokens;
      delete accepted.image_output_tokens;
    }
  }
  if (conflicts.length === 0) return { usage };
  return {
    usage: accepted,
    conflict: conflicts.join("; "),
    ...(accepted === usage ? {} : { reported: usage }),
  };
}
