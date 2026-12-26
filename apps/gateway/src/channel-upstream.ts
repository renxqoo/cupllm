import {
  openChannelUpstream,
  type ChannelUpstream,
  type StoredChannelKey,
  type UpstreamTransport,
} from "@gateway/providers";
import type { GatewayDeps } from "./inference/types.ts";

export async function resolveChannelUpstream(
  deps: GatewayDeps,
  channelId: string,
  channelKeyId: string,
): Promise<ChannelUpstream | null> {
  const channel = deps.snapshotStore.get().channelsById.get(channelId);
  const key = channel?.keys.find(({ id }) => id === channelKeyId);
  if (channel && key) {
    const { config } = channel.resolvedProvider.provider;
    return { baseUrl: channel.baseUrl, config, secret: key.secret };
  }
  const [row] = await deps.db<StoredChannelKey[]>`
    SELECT
      k.channel_id, k.id AS channel_key_id, c.provider_preset, c.base_url, c.routing_policy,
      k.encrypted_secret
    FROM public.channels c
    JOIN public.channel_keys k ON k.channel_id = c.id
    WHERE c.id = ${channelId}::uuid
      AND k.id = ${channelKeyId}::uuid
    LIMIT 1
  `;
  return row ? openChannelUpstream(row, deps.config.encryptionKeyring) : null;
}

export function upstreamAccess(deps: GatewayDeps): UpstreamTransport {
  const { transport, vertexTokens, config } = deps;
  const { allowPrivateUpstream, privateUpstreamCidrs } = config;
  return { transport, vertexTokens, allowPrivateUpstream, privateUpstreamCidrs };
}
