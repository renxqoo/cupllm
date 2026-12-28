import {
  encodeTokenCount,
  parseProviderJson,
  prepareUpstreamRequest,
  readProviderTokenCount,
} from "@gateway/ai";
import { readBounded } from "@gateway/contracts";
import { stripRoutingExtensions, type DispatchCandidate } from "../routing.ts";
import { getCachedKeySigner } from "./ai.ts";
import type { GatewayDeps } from "./types.ts";
import { readUpstreamError, readUpstreamHead, relayUpstreamError } from "./upstream-result.ts";
import { sendUpstreamFast } from "./upstream-send.ts";

const utf8Decoder = new TextDecoder("utf-8");

export async function dispatchCountTokens(input: {
  deps: GatewayDeps;
  protocol: "messages" | "responses" | "gemini";
  requestId: string;
  clientBody: Record<string, unknown>;
  clientHeaders: Headers;
  estimatedTokens: number;
  candidates: readonly DispatchCandidate[];
  signal: AbortSignal;
}): Promise<Response> {
  const { deps, protocol, requestId, clientBody, clientHeaders, estimatedTokens, candidates } =
    input;

  for (const candidate of candidates) {
    if (input.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    const attemptController = new AbortController();
    const timeoutMs = Math.max(deps.config.connectTimeoutMs, 5_000);
    const timer = setTimeout(() => attemptController.abort(new Error("count_timeout")), timeoutMs);
    timer.unref();
    const onAbort = () => attemptController.abort(input.signal.reason);
    input.signal.addEventListener("abort", onAbort, { once: true });

    try {
      const outboundBody = stripRoutingExtensions(
        clientBody,
        protocol,
        candidate.model.publicId,
        false,
      );
      const signer = getCachedKeySigner(candidate.channelKey, deps.vertexTokens);
      const prepared = await prepareUpstreamRequest({
        binding: candidate.route.binding,
        signer,
        operation: protocol,
        clientBody: outboundBody,
        ...(outboundBody !== clientBody ? { canMutateClientBody: true } : {}),
        clientHeaders,
        isStream: false,
        estimateInputTokens: false,
        signal: attemptController.signal,
      });
      if (!prepared.tokenCount) continue;

      const fastResult = await sendUpstreamFast(deps, prepared.tokenCount.url, {
        method: "POST",
        headers: prepared.tokenCount.headers,
        body: prepared.tokenCount.body,
        signal: attemptController.signal,
        dispatchDeadline: performance.now() + timeoutMs,
      });

      const { status, contentType } = readUpstreamHead(fastResult);
      if (status >= 200 && status < 300) {
        try {
          const bytes = fastResult.fast
            ? fastResult.body
            : await readBounded(
                fastResult.response.body,
                deps.config.maxBodyBytes,
                attemptController.signal,
              );
          const parsed = parseProviderJson(utf8Decoder.decode(bytes));
          const counted = readProviderTokenCount(parsed, prepared.tokenCount.inputTokensPath);
          if (counted !== undefined) {
            return new Response(JSON.stringify(encodeTokenCount(protocol, counted)), {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-request-id": requestId,
                "x-gateway-channel": candidate.route.channel.name,
              },
            });
          }
        } catch {}
        continue;
      }

      if (
        status >= 400 &&
        status < 500 &&
        status !== 401 &&
        status !== 402 &&
        status !== 403 &&
        status !== 429
      ) {
        return relayUpstreamError({
          operation: protocol,
          requestId,
          channelName: candidate.route.channel.name,
          status,
          contentType,
          bytes: await readUpstreamError(
            fastResult,
            deps.config.maxBodyBytes,
            attemptController.signal,
          ),
        });
      }
    } catch {
      continue;
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", onAbort);
    }
  }

  return new Response(JSON.stringify(encodeTokenCount(protocol, estimatedTokens)), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-request-id": requestId,
    },
  });
}
