import {
  splitCacheWrites,
  type CompiledSnapshot,
  type ReservationOutputBound,
} from "@gateway/kernel";
import type { Usage } from "@gateway/ai/values";
import {
  evaluateSnapshotAtoms,
  quoteReservationAtoms,
  type RequestMeasurement,
} from "../pricing.ts";
import type { SessionEvidence } from "../session-evidence.ts";
import { recordedQuantity, totalInput } from "./usage-bounds.ts";

const SAFETY_MS = 60_000;
const FIVE_MINUTES_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;

type CacheEvidence = Pick<
  SessionEvidence,
  "cacheRead" | "cacheWritten" | "cacheMarked" | "hourlyCache"
>;

export function cacheEvidence(usage: Usage, cacheMarked: boolean): CacheEvidence {
  const writes = splitCacheWrites(usage);
  const cacheRead = recordedQuantity(usage.cached_input_tokens);
  return {
    cacheRead: Number(cacheRead),
    cacheWritten: Number(totalInput(usage) - cacheRead - recordedQuantity(usage.input_tokens)),
    cacheMarked,
    hourlyCache:
      recordedQuantity(writes.cache_write_1h_tokens) > 0n &&
      recordedQuantity(writes.cache_write_5m_tokens) === 0n &&
      recordedQuantity(writes.cache_write_tokens) === 0n,
  };
}

export function expectedCacheTokens(
  evidence: SessionEvidence,
  request: { readonly channelKeyId: string; readonly cacheMarked: boolean; readonly nowMs: number },
): number {
  const lifetimeMs = (evidence.hourlyCache ? HOUR_MS : FIVE_MINUTES_MS) - SAFETY_MS;
  if (
    evidence.channelKeyId !== request.channelKeyId ||
    request.nowMs - evidence.endedAtMs > lifetimeMs ||
    (evidence.cacheMarked && !request.cacheMarked)
  )
    return 0;
  return evidence.cacheRead + (evidence.cacheMarked ? evidence.cacheWritten : 0);
}

function cacheSavingAtoms(
  price: CompiledSnapshot,
  measurement: RequestMeasurement,
  outputBound: ReservationOutputBound,
  cachedTokens: number,
): bigint {
  const { formula, cliff, raw } = price.card;
  if (formula || cliff || raw.progressive || raw.rates.cached_input_tokens === undefined) return 0n;
  const quote = (estimatedInputTokens: number) =>
    quoteReservationAtoms(price, { ...measurement, estimatedInputTokens }, outputBound);
  const inputTokens = measurement.estimatedInputTokens ?? 0;
  const saving =
    quote(inputTokens) -
    quote(inputTokens - cachedTokens) -
    evaluateSnapshotAtoms(price, {
      input_tokens: "0",
      output_tokens: "0",
      cached_input_tokens: String(cachedTokens),
    });
  return saving > 0n ? saving : 0n;
}

export function expectedCacheSavingAtoms(input: {
  readonly prices: readonly CompiledSnapshot[];
  readonly measurement: RequestMeasurement;
  readonly outputBound: ReservationOutputBound;
  readonly cachedTokens: number;
}): bigint {
  const { prices, measurement, outputBound } = input;
  const cachedTokens = Math.min(input.cachedTokens, measurement.estimatedInputTokens ?? 0);
  if (prices.length === 0 || cachedTokens <= 0) return 0n;
  return prices
    .map((price) => cacheSavingAtoms(price, measurement, outputBound, cachedTokens))
    .reduce((least, saving) => (saving < least ? saving : least));
}
