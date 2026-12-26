import {
  sanitizeProviderHeaders,
  type DeclarativeProvider,
  type DeclarativeProviderConfig,
} from "@gateway/ai";
import type { AuthSchemeConfig } from "@gateway/ai/values";
import { getProviderPreset } from "./presets/index.ts";
import type { ProviderPreset } from "./presets/types.ts";

export type ChannelProviderConfig = {
  readonly base_url?: string | undefined;
  readonly extra_headers?: Readonly<Record<string, string>> | undefined;
  readonly routing_policy?:
    | {
        readonly extra_headers?: Readonly<Record<string, string>> | undefined;
        readonly auth?: AuthSchemeConfig | undefined;
      }
    | undefined;
};

export type ResolvedChannelProvider = {
  readonly preset: Readonly<ProviderPreset>;
  readonly baseUrl: string;
  readonly provider: DeclarativeProvider;
};

function mergeExtraHeaders(
  presetConfig: DeclarativeProviderConfig,
  channelConfig?: ChannelProviderConfig,
): DeclarativeProviderConfig {
  const routingHeaders = channelConfig?.routing_policy?.extra_headers;
  const directHeaders = channelConfig?.extra_headers;
  if (!routingHeaders && !directHeaders) {
    return presetConfig;
  }
  const combined = sanitizeProviderHeaders({
    ...presetConfig.extra_headers,
    ...routingHeaders,
    ...directHeaders,
  });
  return {
    ...presetConfig,
    ...(Object.keys(combined).length > 0 ? { extra_headers: combined } : {}),
  };
}

export function resolveChannelProvider(
  presetKey: string,
  channelConfig?: ChannelProviderConfig,
): ResolvedChannelProvider | null {
  const preset = getProviderPreset(presetKey);
  if (!preset) return null;
  const auth = channelConfig?.routing_policy?.auth;
  const merged = mergeExtraHeaders(preset.config, channelConfig);
  const config = auth ? { ...merged, auth } : merged;
  const baseUrl = channelConfig?.base_url?.trim() || preset.default_base_url;
  return {
    preset,
    baseUrl,
    provider: {
      name: preset.key,
      version: preset.version,
      config,
    },
  };
}
