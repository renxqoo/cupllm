import { GatewayError } from "@gateway/contracts";
import {
  resolveChannelProvider,
  testChannelChat,
  testChannelConnection,
  type ChannelConnectionTestResult,
} from "@gateway/providers";
import { decryptWithKeyring } from "@gateway/runtime";
import type { SQL } from "bun";
import type { ConsoleDeps } from "../deps.ts";
import { parseJsonField } from "../http.ts";

export type ChannelMetaRow = {
  id: string;
  name: string;
  provider_preset: string;
  base_url: string;
  routing_policy: Record<string, unknown> | string;
  enabled: boolean;
  auto_disabled_reason: string | null;
};

type ChannelKeySecretRow = {
  id: string;
  encrypted_secret: string;
  enabled: boolean;
};

export async function loadChannelAndSecret(
  db: SQL,
  deps: ConsoleDeps,
  channelId: string,
  options: {
    readonly channelKeyId?: string | undefined;
    readonly explicitSecret?: string | undefined;
    readonly allowMissingKey?: boolean | undefined;
  } = {},
): Promise<{
  readonly channel: ChannelMetaRow;
  readonly routingPolicy: Record<string, unknown>;
  readonly secret: string;
  readonly keyId: string | null;
}> {
  const [channel] = await db<ChannelMetaRow[]>`
    SELECT id, name, provider_preset, base_url, routing_policy, enabled, auto_disabled_reason
    FROM public.channels
    WHERE id = ${channelId}::uuid
  `;
  if (!channel) {
    throw new GatewayError(404, "channel_not_found", "Channel not found");
  }
  const routingPolicy = parseJsonField<Record<string, unknown>>(channel.routing_policy, {});

  if (options.explicitSecret !== undefined) {
    return { channel, routingPolicy, secret: options.explicitSecret, keyId: null };
  }

  let keyRow: ChannelKeySecretRow | undefined;
  if (options.channelKeyId) {
    const [found] = await db<ChannelKeySecretRow[]>`
      SELECT id, encrypted_secret, enabled
      FROM public.channel_keys
      WHERE id = ${options.channelKeyId}::uuid AND channel_id = ${channelId}::uuid
    `;
    if (!found) {
      throw new GatewayError(404, "channel_key_not_found", "Channel key not found");
    }
    keyRow = found;
  } else {
    const [found] = await db<ChannelKeySecretRow[]>`
      SELECT id, encrypted_secret, enabled
      FROM public.channel_keys
      WHERE channel_id = ${channelId}::uuid
      ORDER BY enabled DESC, weight DESC, created_at ASC
      LIMIT 1
    `;
    keyRow = found;
  }

  if (!keyRow) {
    const resolved = resolveChannelProvider(channel.provider_preset, {
      base_url: channel.base_url,
      routing_policy: routingPolicy,
    });
    const authScheme = resolved?.provider.config.auth.scheme;
    if (options.allowMissingKey || authScheme === "none") {
      return { channel, routingPolicy, secret: "", keyId: null };
    }
    throw new GatewayError(400, "no_channel_key", "Channel has no configured API key");
  }

  const secret = decryptWithKeyring(
    keyRow.encrypted_secret,
    deps.config.encryptionKeyring,
    `channel_key:${channelId}:${keyRow.id}`,
  );
  return { channel, routingPolicy, secret, keyId: keyRow.id };
}

export function executeChannelTestProbe(input: {
  readonly mode: "models" | "chat_minimal";
  readonly channel: ChannelMetaRow;
  readonly routingPolicy: Record<string, unknown>;
  readonly secret: string;
  readonly upstreamModel?: string | undefined;
  readonly deps: ConsoleDeps;
}): Promise<ChannelConnectionTestResult> {
  const { config, vertexTokens, upstreamFetch } = input.deps;
  const probe = {
    providerPreset: input.channel.provider_preset,
    baseUrl: input.channel.base_url,
    routingPolicy: input.routingPolicy,
    secret: input.secret,
    vertexTokens,
    allowPrivateUpstream: config.allowPrivateUpstream,
    privateUpstreamCidrs: config.privateUpstreamCidrs,
    fetchImpl: upstreamFetch,
  };
  return input.mode === "chat_minimal"
    ? testChannelChat(probe, input.upstreamModel!)
    : testChannelConnection(probe);
}
