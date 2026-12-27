import { compileProviderBinding } from "@gateway/ai";
import type { Operation } from "@gateway/ai/values";
import type { ChannelRoutingPolicy } from "@gateway/contracts";
import { resolveChannelProvider } from "@gateway/providers";
import type {
  CatalogChannel,
  CatalogChannelKey,
  CatalogModel,
  CatalogModelRoute,
  ChannelRuntimeOverride,
} from "../snapshot.ts";

export function makeModel(
  publicId: string,
  allowedOperations: readonly Operation[] = [],
): CatalogModel {
  return {
    id: `model-${publicId}`,
    publicId,
    displayName: publicId,
    providerFamily: "openai",
    capabilities: ["chat"],
    allowedOperations,
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    enabled: true,
  };
}

export function makeKey(
  id: string,
  channelId: string,
  overrides: Partial<CatalogChannelKey> = {},
): CatalogChannelKey {
  return {
    id,
    channelId,
    label: id,
    secret: `sk-${id}`,
    secretHint: `...${id}`,
    weight: 100,
    enabled: true,
    cooldownUntilMs: 0,
    consecutiveFailures: 0,
    lastErrorCode: null,
    ...overrides,
  };
}

export function makeRoute(input: {
  id: string;
  model: CatalogModel;
  channelId: string;
  channelName: string;
  preset?: string;
  priority?: number;
  weight?: number;
  costMultiplierBps?: number;
  routingPolicy?: ChannelRoutingPolicy;
  runtimeOverride?: ChannelRuntimeOverride | null;
  operations?: readonly Operation[];
  keys?: CatalogChannelKey[];
}): CatalogModelRoute {
  const preset = input.preset ?? "openai";
  const resolvedProvider = resolveChannelProvider(preset, {
    base_url: `https://${input.channelName}.example.test`,
    routing_policy: input.routingPolicy,
  });
  if (!resolvedProvider) throw new Error(`Unknown preset ${preset}`);
  const channel: CatalogChannel = {
    id: input.channelId,
    name: input.channelName,
    providerPreset: preset,
    baseUrl: resolvedProvider.baseUrl,
    routingPolicy: input.routingPolicy ?? {},
    costMultiplierBps: input.costMultiplierBps ?? 10_000,
    softBudgetUsdAtoms: null,
    softBudgetWindow: null,
    priority: input.priority ?? 100,
    weight: input.weight ?? 100,
    enabled: true,
    autoDisabledReason: null,
    runtimeOverride: input.runtimeOverride ?? null,
    keys: input.keys ?? [makeKey(`${input.channelId}-k1`, input.channelId)],
    resolvedProvider,
  };
  const binding = compileProviderBinding(resolvedProvider.provider, {
    baseUrl: channel.baseUrl,
    upstreamModel: input.model.publicId,
    channelAdapterConfig: undefined,
    routeAdapterOverrides: undefined,
    requestPolicy: undefined,
  });
  return {
    id: input.id,
    modelId: input.model.id,
    channelId: channel.id,
    upstreamModelId: input.model.publicId,
    priority: input.priority ?? 100,
    weight: input.weight ?? 100,
    operations: input.operations ?? [],
    requestPolicy: undefined,
    retryPolicy: undefined,
    fallbackSubsidyPolicy: null,
    enabled: true,
    channel,
    binding,
  };
}
