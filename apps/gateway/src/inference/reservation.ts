import {
  hidesNoOutput,
  requestedCacheWrites,
  reservationProfile,
  reserveRequestTokens,
} from "@gateway/ai";
import type { CompiledSnapshot, ReservationOutputBound } from "@gateway/kernel";
import { isConversationalOperation } from "@gateway/ai/values";
import type { RequestMeasurement } from "../pricing.ts";
import type { DispatchCandidate } from "../routing.ts";
import type { DecodedInferenceRequest } from "./types.ts";

const BPS = 10_000;

export type ReservationInputPolicy = {
  readonly inputSafetyBps: number;
  readonly strictInput: boolean;
  readonly sessionInputTokens?: number | undefined;
};

function reservationProfiles(
  { operation, isStream }: DecodedInferenceRequest,
  candidates: readonly DispatchCandidate[],
) {
  return [...new Set(candidates.map(({ route }) => route.binding))].map((binding) =>
    reservationProfile(binding, operation, isStream),
  );
}

export function reservationImageLimit(
  decoded: DecodedInferenceRequest,
  candidates: readonly DispatchCandidate[],
): number {
  return Math.max(
    ...reservationProfiles(decoded, candidates).map((profile) => profile.maxTokensPerImage),
  );
}

export function reservationMeasurementFor(
  decoded: DecodedInferenceRequest,
  candidates: readonly DispatchCandidate[],
  { inputSafetyBps, strictInput, sessionInputTokens }: ReservationInputPolicy,
): RequestMeasurement {
  const { operation, clientBody, filePin, reservationMeasurement } = decoded;
  if (reservationMeasurement.estimatedInputTokens === undefined || candidates.length === 0)
    return reservationMeasurement;
  const profiles = reservationProfiles(decoded, candidates);
  let maxTokensPerImage = -Infinity;
  let allMarkedCacheOnly = true;
  for (let i = 0; i < profiles.length; i++) {
    const profile = profiles[i]!;
    if (profile.maxTokensPerImage > maxTokensPerImage) {
      maxTokensPerImage = profile.maxTokensPerImage;
    }
    if (!profile.writesMarkedCacheOnly) allMarkedCacheOnly = false;
  }
  let contextWindow = 0;
  for (let i = 0; i < candidates.length; i++) {
    const cw = candidates[i]!.model.contextWindow;
    if (cw > contextWindow) contextWindow = cw;
  }
  const repeatsInput = Boolean(reservationMeasurement.authorizedHostedTools?.size);
  const conservative =
    reserveRequestTokens(operation, clientBody, {
      maxTokensPerImage,
      ...(strictInput ? { unknownSizeTokens: contextWindow } : {}),
      ...(decoded.estimatedBodyTokens !== undefined
        ? { estimatedInputTokens: decoded.estimatedBodyTokens }
        : {}),
    }) + (filePin?.inputTokens ?? 0);
  const reserved = Math.max(
    decoded.estimatedInputTokens,
    Math.ceil((conservative * inputSafetyBps) / BPS),
    strictInput && repeatsInput ? contextWindow : 0,
  );
  return {
    ...reservationMeasurement,
    estimatedInputTokens: Math.max(
      1,
      repeatsInput
        ? reserved
        : Math.min(reserved, contextWindow, sessionInputTokens ?? contextWindow),
    ),
    cacheWrites: allMarkedCacheOnly ? requestedCacheWrites(clientBody) : "any",
  };
}

export function firstHeldOutput(input: {
  readonly decoded: DecodedInferenceRequest;
  readonly candidates: readonly DispatchCandidate[];
  readonly prices: readonly CompiledSnapshot[];
  readonly segmentTokens: number;
  readonly moderationBuffered?: boolean | undefined;
}): ReservationOutputBound {
  const { decoded, candidates, prices, segmentTokens, moderationBuffered } = input;
  const { operation, isStream, clientBody, requestedOutputBound, routing } = decoded;
  const segmented =
    segmentTokens > 0 &&
    !moderationBuffered &&
    isStream &&
    isConversationalOperation(operation) &&
    decoded.candidates === 1 &&
    !routing.enableThinking &&
    !decoded.reservationMeasurement.authorizedHostedTools?.size &&
    requestedOutputBound !== "ceiling" &&
    candidates.length > 0 &&
    prices.every(({ card }) => !card.formula) &&
    candidates.every(({ route }) => hidesNoOutput(route.binding, operation, isStream, clientBody));
  return segmented ? Math.min(requestedOutputBound, segmentTokens) : requestedOutputBound;
}
