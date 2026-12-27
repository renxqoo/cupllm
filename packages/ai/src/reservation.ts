import { plannedProtocol, renderDeclarativeEndpoint, type ProviderBinding } from "./binding.ts";
import { CACHE_MARK_FIELDS, requestedThinking } from "./protocol/usage/controls.ts";
import { supportsExplicitThinkingOff } from "./provider/request-validation.ts";
import { DEFAULT_MAX_TOKENS_PER_IMAGE } from "./protocol/usage/token-rules.ts";
import type { Operation } from "./values/vocabulary.ts";

export type ReservationProfile = {
  readonly maxTokensPerImage: number;
  readonly writesMarkedCacheOnly: boolean;
};

function imageTokenLimit(
  binding: ProviderBinding,
  operation: Operation,
  isStream: boolean,
): number {
  const protocol = plannedProtocol(binding, operation, isStream);
  const rule = protocol && binding.overrides.modelProfile?.input_image_tokens?.[protocol];
  if (!rule) return DEFAULT_MAX_TOKENS_PER_IMAGE;
  if (rule.endpoints) {
    const url = renderDeclarativeEndpoint(binding, binding.resolved.config, operation, isStream);
    if (!rule.endpoints.includes(url.origin + url.pathname)) return DEFAULT_MAX_TOKENS_PER_IMAGE;
  }
  return rule.max_tokens_per_image;
}

const THINKING_FIELDS = ["thinking", "reasoning", "effort"] as const;

function rewrites({ overrides }: ProviderBinding, fields: readonly string[]): boolean {
  const transforms = JSON.stringify([
    overrides.request_transforms,
    overrides.requestRules ?? [],
  ]).toLowerCase();
  return fields.some((field) => transforms.includes(field));
}

export function hidesNoOutput(
  binding: ProviderBinding,
  operation: Operation,
  isStream: boolean,
  body: Record<string, unknown>,
): boolean {
  const protocol = plannedProtocol(binding, operation, isStream);
  const models = binding.overrides.modelProfile;
  const profile = protocol && (models?.reasoning_by_protocol?.[protocol] ?? models?.reasoning);
  if (!protocol || !profile || rewrites(binding, THINKING_FIELDS)) return false;
  if (profile.kind === "unsupported") return true;
  const thinking = requestedThinking(body);
  if (thinking === "off") return supportsExplicitThinkingOff(profile, protocol);
  return thinking === "unset" && protocol === "messages" && profile.kind === "budget";
}

export function reservationProfile(
  binding: ProviderBinding,
  operation: Operation,
  isStream: boolean,
): ReservationProfile {
  return {
    maxTokensPerImage: imageTokenLimit(binding, operation, isStream),
    writesMarkedCacheOnly:
      binding.resolved.config.explicit_cache_control_only === true &&
      !rewrites(binding, CACHE_MARK_FIELDS),
  };
}
