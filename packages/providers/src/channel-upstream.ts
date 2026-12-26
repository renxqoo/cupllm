import { parseProviderJson, type DeclarativeProviderConfig } from "@gateway/ai";
import { optionalObject } from "@gateway/ai/values";
import { readBounded, UpstreamPreDispatchError } from "@gateway/contracts";
import { parseJsonField } from "@gateway/kernel";
import {
  applyAuthToRequest,
  type createTransport,
  decryptWithKeyring,
  type EncryptionKeyring,
  type VertexTokens,
} from "@gateway/runtime";
import {
  buildAsyncTaskCancelUrl,
  buildAsyncTaskStatusUrl,
  classifyAsyncTaskPollResponse,
  type AsyncTaskPollClassification,
} from "./async-task-poll.ts";
import { resolveChannelProvider, type ChannelProviderConfig } from "./resolve.ts";

export type ChannelUpstream = {
  readonly baseUrl: string;
  readonly config: DeclarativeProviderConfig;
  readonly secret: string;
};

export type StoredChannelKey = {
  readonly channel_id: string;
  readonly channel_key_id: string;
  readonly provider_preset: string;
  readonly base_url: string;
  readonly routing_policy: Record<string, unknown> | string | null;
  readonly encrypted_secret: string;
};

export type UpstreamRequestOptions = {
  readonly vertexTokens: VertexTokens;
  readonly signal: AbortSignal;
  readonly accept?: string | undefined;
};

export type UpstreamTask = { readonly id: string; readonly operation: "videos" | "batches" };

export type UpstreamTransport = {
  readonly transport: Pick<ReturnType<typeof createTransport>, "fetchFast">;
  readonly vertexTokens: VertexTokens;
  readonly allowPrivateUpstream: boolean;
  readonly privateUpstreamCidrs: readonly string[];
};

const MAX_TASK_BODY_BYTES = 1024 * 1024;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type SignedUpstreamRequest = {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
};

export function openChannelUpstream(
  row: StoredChannelKey,
  keyring: EncryptionKeyring,
): ChannelUpstream | null {
  const resolved = resolveChannelProvider(row.provider_preset, {
    base_url: row.base_url,
    routing_policy: parseJsonField<ChannelProviderConfig["routing_policy"]>(row.routing_policy, {}),
  });
  if (!resolved) return null;
  try {
    const secret = decryptWithKeyring(
      row.encrypted_secret,
      keyring,
      `channel_key:${row.channel_id}:${row.channel_key_id}`,
    );
    return { baseUrl: resolved.baseUrl, config: resolved.provider.config, secret };
  } catch {
    return null;
  }
}

export async function signUpstreamRequest(
  upstream: ChannelUpstream,
  method: string,
  url: URL,
  { vertexTokens, signal, accept = "application/json" }: UpstreamRequestOptions,
): Promise<SignedUpstreamRequest> {
  if (url.origin !== new URL(upstream.baseUrl).origin)
    throw new UpstreamPreDispatchError("unsafe_upstream", "Upstream request left its origin");
  const headers = new Headers({ accept, ...upstream.config.extra_headers });
  await applyAuthToRequest({
    auth: upstream.config.auth,
    secret: upstream.secret,
    method,
    url,
    headers,
    body: new Uint8Array(0),
    vertexTokens,
    signal,
  });
  return { url, method, headers: Object.fromEntries(headers.entries()) };
}

export function buildAsyncTaskRequest(
  upstream: ChannelUpstream,
  task: UpstreamTask,
  action: "status" | "cancel",
  options: UpstreamRequestOptions,
): Promise<SignedUpstreamRequest> {
  const build = action === "status" ? buildAsyncTaskStatusUrl : buildAsyncTaskCancelUrl;
  const url = build(upstream.baseUrl, upstream.config, task.id, task.operation);
  return signUpstreamRequest(upstream, action === "status" ? "GET" : "POST", url, options);
}

export async function sendAsyncTaskRequest(
  { transport, vertexTokens, allowPrivateUpstream, privateUpstreamCidrs }: UpstreamTransport,
  upstream: ChannelUpstream,
  task: UpstreamTask,
  action: "status" | "cancel",
  timeoutMs: number,
): Promise<{ readonly ok: boolean; readonly body: Uint8Array }> {
  const signal = AbortSignal.timeout(timeoutMs);
  const request = await buildAsyncTaskRequest(upstream, task, action, { vertexTokens, signal });
  const { url, method, headers } = request;
  const result = await transport.fetchFast(
    url,
    { method, headers, signal, dispatchDeadline: performance.now() + timeoutMs },
    allowPrivateUpstream,
    privateUpstreamCidrs,
  );
  const status = result.fast ? result.status : result.response.status;
  const body = result.fast
    ? result.body
    : await readBounded(result.response.body, MAX_TASK_BODY_BYTES, signal);
  return { ok: status >= 200 && status < 300, body };
}

export async function pollAsyncTask(
  access: UpstreamTransport,
  upstream: ChannelUpstream,
  task: UpstreamTask,
  timeoutMs: number,
): Promise<{
  readonly body: Record<string, unknown>;
  readonly outcome: AsyncTaskPollClassification;
} | null> {
  try {
    const answer = await sendAsyncTaskRequest(access, upstream, task, "status", timeoutMs);
    const body = answer.ok && optionalObject(parseProviderJson(utf8Decoder.decode(answer.body)));
    const outcome = body && classifyAsyncTaskPollResponse(body, upstream.config);
    return body && outcome ? { body, outcome } : null;
  } catch {
    return null;
  }
}
