import { GatewayError, readBounded } from "@gateway/contracts";
import type { GatewayConfig } from "../config.ts";

export function createRequestBodyBudget(limit: number) {
  let used = 0;
  return {
    open() {
      let reserved = 0;
      return {
        track(delta: number) {
          if (used + delta > limit)
            throw new GatewayError(
              503,
              "body_capacity_exceeded",
              "Gateway upload capacity exceeded",
            );
          used += delta;
          reserved += delta;
        },
        release() {
          used -= reserved;
          reserved = 0;
        },
      };
    },
  };
}

export type BodyInput = {
  readonly onBodyBytes?: (delta: number) => void;
  readonly drainSignal?: AbortSignal;
};

export async function readGatewayBody({
  request,
  deps,
  onBodyBytes,
  drainSignal,
}: BodyInput & {
  readonly request: Request;
  readonly deps: {
    readonly config: Pick<GatewayConfig, "maxBodyBytes" | "requestBodyIdleTimeoutMs">;
  };
}) {
  const { maxBodyBytes, requestBodyIdleTimeoutMs } = deps.config;
  const declared = Number(request.headers.get("content-length"));
  if (declared > maxBodyBytes || request.signal.aborted || drainSignal?.aborted) {
    void request.body?.cancel().catch(() => undefined);
    if (declared > maxBodyBytes)
      throw new GatewayError(413, "body_too_large", "Payload exceeds the configured size limit");
    if (request.signal.aborted)
      throw new GatewayError(499, "client_aborted", "Client disconnected");
    throw new GatewayError(503, "gateway_draining", "Gateway is shutting down");
  }
  const idle = new AbortController();
  const timer = setTimeout(
    () => idle.abort(new GatewayError(408, "request_body_timeout", "Request body idle timeout")),
    requestBodyIdleTimeoutMs,
  );
  timer.unref();
  const signal = AbortSignal.any([
    idle.signal,
    request.signal,
    ...(drainSignal ? [drainSignal] : []),
  ]);
  try {
    return await readBounded(request.body, maxBodyBytes, signal, (delta) => {
      timer.refresh();
      onBodyBytes?.(delta);
    });
  } catch (error) {
    if (request.signal.aborted)
      throw new GatewayError(499, "client_aborted", "Client disconnected");
    if (drainSignal?.aborted)
      throw new GatewayError(503, "gateway_draining", "Gateway is shutting down");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
