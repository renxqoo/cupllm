import type { FastUpstreamResult } from "@gateway/contracts";
import type { GatewayDeps, GatewayTransport } from "./types.ts";

export type UpstreamFastInit = Parameters<GatewayTransport["fetchFast"]>[1];

export function sendUpstreamFast(
  deps: Pick<GatewayDeps, "transport" | "config">,
  url: URL,
  init: UpstreamFastInit,
): Promise<FastUpstreamResult> {
  const { allowPrivateUpstream, privateUpstreamCidrs } = deps.config;
  const syncDispatch =
    typeof deps.transport.tryPrepareDispatchSync === "function"
      ? deps.transport.tryPrepareDispatchSync(url, allowPrivateUpstream, privateUpstreamCidrs)
      : null;
  return syncDispatch
    ? syncDispatch.fetchFast(init)
    : deps.transport.fetchFast(url, init, allowPrivateUpstream, privateUpstreamCidrs);
}
