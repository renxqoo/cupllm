import { DomainError } from "./errors.ts";
import { hostedToolDimensions, type HostedToolDimension, type Usage } from "@gateway/ai/values";
import { compareRational, ZERO_RATIONAL } from "./pricing/rational.ts";
import type { ExactRational } from "./pricing/types.ts";

export type ReservationMeasurement = {
  inputCharacters?: string | undefined;
  estimatedInputTokens?: number | undefined;
  tokenizerBoundApplied?: boolean;
  visibleInputTokens?: number | undefined;
  images?: unknown;
  authorizedHostedTools?: ReadonlySet<HostedToolDimension> | null | undefined;
  maxToolCalls?: Partial<Record<HostedToolDimension, number>> | undefined;
  maxTotalToolCalls?: number | undefined;
};

export function applyHostedToolAuthorization(
  usage: Usage,
  authorized: ReservationMeasurement["authorizedHostedTools"],
): void {
  if (authorized === undefined) return;
  for (const dimension of hostedToolDimensions) {
    if (usage[dimension] !== undefined && !authorized?.has(dimension)) usage[dimension] = "0";
  }
}

export function limitTotalHostedTools(
  usage: Usage,
  limit: number | undefined,
  rateFor: (dimension: HostedToolDimension) => ExactRational | undefined,
): Usage {
  if (limit === undefined) return usage;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new DomainError("billing_ceiling", "Invalid total hosted tool call limit");
  }
  let remaining = BigInt(limit);
  const entries = hostedToolDimensions.flatMap((dimension) => {
    const value = BigInt(usage[dimension] ?? "0");
    return value > 0n ? [{ dimension, value, rate: rateFor(dimension) ?? ZERO_RATIONAL }] : [];
  });
  if (entries.reduce((sum, { value }) => sum + value, 0n) <= remaining) return usage;
  const bounded = { ...usage };
  entries.sort((left, right) => compareRational(right.rate, left.rate));
  for (const { dimension, value } of entries) {
    const allowed = value < remaining ? value : remaining;
    bounded[dimension] = String(allowed);
    remaining -= allowed;
  }
  return bounded;
}

export function exceedsVisibleInputCeiling(
  ceiling: string | undefined,
  visibleTokens: number | undefined,
): boolean {
  if (visibleTokens !== undefined && (!Number.isSafeInteger(visibleTokens) || visibleTokens < 0)) {
    throw new DomainError(
      "billing_ceiling",
      "visibleInputTokens must be a nonnegative safe integer",
    );
  }
  return (
    ceiling !== undefined && visibleTokens !== undefined && BigInt(visibleTokens) > BigInt(ceiling)
  );
}

export type ReservationOutputBound = number | "ceiling";
