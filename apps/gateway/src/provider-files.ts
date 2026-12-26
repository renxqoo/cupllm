import {
  collectFileReferences,
  createGeneratedFileStream,
  parseProviderJson,
  registerUnaryFiles,
  type GeneratedFileReference,
} from "@gateway/ai";
import { object, optionalObject } from "@gateway/ai/values";
import { GatewayError, readBounded } from "@gateway/contracts";
import {
  buildGeneratedFileUrl,
  signUpstreamRequest,
  type ChannelUpstream,
} from "@gateway/providers";
import { visibleToKey, type AuthenticatedApiKey } from "./auth.ts";
import { resolveChannelUpstream, upstreamAccess } from "./channel-upstream.ts";
import type { GatewayDeps } from "./inference/types.ts";
import type { DispatchCandidate } from "./routing.ts";

type JsonObject = Record<string, unknown>;
type UpstreamFile = { readonly id: string; readonly containerId: string | null };
type FileRow = {
  file_id: string;
  container_id: string | null;
  channel_id: string;
  channel_key_id: string;
};
type FileRequest = { method: "GET" | "DELETE"; content?: true; signal: AbortSignal };

const NAME_TIMEOUT_MS = 5_000;
const METADATA_LIMIT = 1024 * 1024;
const CONVERTED_CONTAINER = /^cntr_gw_/;

export type FileDetails = {
  readonly id: string;
  readonly containerId: string | null;
  readonly name: string;
  readonly bytes: number;
  readonly mime: string;
  readonly createdAt: number;
  readonly downloadable: boolean;
  readonly purpose: string;
};

function fileNotFound(id: string): GatewayError {
  return new GatewayError(404, "file_not_found", `File ${id} was not found`);
}

async function requestFile(
  deps: GatewayDeps,
  upstream: ChannelUpstream,
  file: UpstreamFile,
  { method, content, signal }: FileRequest,
): Promise<Response> {
  const url = buildGeneratedFileUrl(upstream.baseUrl, upstream.config, file, content === true);
  const accept = content ? "*/*" : "application/json";
  const { transport, vertexTokens, allowPrivateUpstream, privateUpstreamCidrs } =
    upstreamAccess(deps);
  const options = { vertexTokens, signal, accept };
  const { headers } = await signUpstreamRequest(upstream, method, url, options);
  const result = await transport.fetchFast(
    url,
    {
      method,
      headers,
      signal,
      dispatchDeadline: performance.now() + deps.config.connectTimeoutMs,
    },
    allowPrivateUpstream,
    privateUpstreamCidrs,
  );
  if (!result.fast) return result.response;
  return new Response(result.body as BodyInit, {
    status: result.status,
    headers: { "content-type": result.contentType },
  });
}

async function readDetails(
  deps: GatewayDeps,
  upstream: ChannelUpstream,
  file: UpstreamFile,
  signal: AbortSignal,
): Promise<FileDetails> {
  const response = await requestFile(deps, upstream, file, { method: "GET", signal });
  await requireSuccess(response, file.id);
  const bytes = await readBounded(response.body, METADATA_LIMIT, signal);
  const body = object(parseProviderJson(new TextDecoder().decode(bytes)));
  const path = typeof body.path === "string" ? body.path.split("/").at(-1) : undefined;
  const created =
    typeof body.created_at === "number"
      ? body.created_at
      : Math.floor(Date.parse(String(body.created_at)) / 1000);
  return {
    id: file.id,
    containerId: file.containerId,
    name: String(body.filename ?? path ?? file.id),
    bytes: Number(body.size_bytes ?? body.bytes ?? 0),
    mime: String(body.mime_type ?? "application/octet-stream"),
    createdAt: Number.isFinite(created) ? created : 0,
    downloadable: body.downloadable !== false,
    purpose: typeof body.purpose === "string" ? body.purpose : "assistants_output",
  };
}

async function requireSuccess(response: Response, id: string): Promise<void> {
  if (response.ok) return;
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 404) throw fileNotFound(id);
  if (response.status === 400 || response.status === 403)
    throw new GatewayError(
      400,
      "file_not_available",
      "The provider does not allow this for the file",
    );
  throw new GatewayError(502, "upstream_file_error", `Upstream returned HTTP ${response.status}`);
}

type FileOwner = {
  readonly deps: GatewayDeps;
  readonly apiKey: AuthenticatedApiKey;
  readonly candidate: DispatchCandidate;
};
type FileRecord = UpstreamFile & { readonly bytes?: number; readonly mime?: string };

async function recordFile(
  { deps, apiKey, candidate }: FileOwner,
  { id, containerId, bytes, mime }: FileRecord,
): Promise<void> {
  await deps.db`
    INSERT INTO public.provider_files (
      organization_id, file_id, container_id, api_key_id, channel_id, channel_key_id, bytes, mime
    )
    VALUES (
      ${apiKey.organizationId}::uuid, ${id}, ${containerId}, ${apiKey.id}::uuid,
      ${candidate.route.channelId}::uuid, ${candidate.channelKey.id}::uuid,
      ${bytes ?? null}::bigint, ${mime ?? null}
    )
    ON CONFLICT DO NOTHING
  `;
}

async function registerFiles(
  owner: FileOwner,
  files: readonly GeneratedFileReference[],
): Promise<Map<string, string>> {
  const { deps, candidate } = owner;
  const { route, channelKey } = candidate;
  const names = new Map<string, string>();
  for (const file of files) await recordFile(owner, file);
  const unnamed = files.filter(({ named }) => !named);
  if (!unnamed.length) return names;
  const upstream = await resolveChannelUpstream(deps, route.channelId, channelKey.id);
  if (!upstream) return names;
  const signal = AbortSignal.timeout(NAME_TIMEOUT_MS);
  await Promise.allSettled(
    unnamed.map(async (file) => {
      names.set(file.id, (await readDetails(deps, upstream, file, signal)).name);
    }),
  );
  return names;
}

export async function registerUploadedFile(
  input: FileOwner & {
    response: Response;
    entries: readonly [string, string | File][];
  },
): Promise<Response> {
  const { response, entries } = input;
  if (!response.ok) return response;
  const body = await response.text();
  const { id } = optionalObject(parseProviderJson(body));
  if (typeof id !== "string" || !id)
    throw new GatewayError(502, "invalid_upstream", "The provider returned no file ID");
  const file = entries.map(([, value]) => value).find((value) => value instanceof File);
  await recordFile(input, {
    id,
    containerId: null,
    ...(file ? { bytes: file.size, mime: file.type } : {}),
  });
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(body, { status: response.status, headers });
}

export async function registerResponseFiles(
  input: FileOwner & { response: Response },
): Promise<Response> {
  const { response } = input;
  if (!response.ok || !response.body) return response;
  const contentType = response.headers.get("content-type") ?? "";
  const register = async (files: readonly GeneratedFileReference[]) => {
    try {
      return await registerFiles(input, files);
    } catch (error) {
      console.error(
        JSON.stringify({
          service: "gateway",
          event: "generated_file_register_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return new Map<string, string>();
    }
  };
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  if (contentType.includes("text/event-stream"))
    return new Response(response.body.pipeThrough(createGeneratedFileStream(register)), {
      status: response.status,
      headers,
    });
  if (!contentType.includes("json")) return response;
  return new Response(await registerUnaryFiles(await response.text(), register), {
    status: response.status,
    headers,
  });
}

export type FilePin = {
  readonly channelId: string;
  readonly channelKeyId: string;
  readonly inputTokens: number;
};

const UNKNOWN_FILE_TOKENS = 4_096;
const MEDIA_TOKENS = 2_048;
const MEDIA_BYTES_PER_TOKEN = 512;
const BYTES_PER_TOKEN = 4;
const PDF_BYTES_PER_TOKEN = 32;

function estimateFileTokens({ bytes, mime }: Pick<ReferenceRow, "bytes" | "mime">): number {
  if (bytes === null) return UNKNOWN_FILE_TOKENS;
  const estimate = (divisor: number) => Math.ceil(Number(bytes) / divisor);
  if (/^(?:image|audio|video)\//.test(mime ?? ""))
    return Math.max(MEDIA_TOKENS, estimate(MEDIA_BYTES_PER_TOKEN));
  return Math.max(
    256,
    estimate(mime === "application/pdf" ? PDF_BYTES_PER_TOKEN : BYTES_PER_TOKEN),
  );
}

type ReferenceRow = {
  file_id: string;
  channel_id: string;
  channel_key_id: string;
  bytes: string | null;
  mime: string | null;
};

export async function resolveReferencedFiles(
  { db }: Pick<GatewayDeps, "db">,
  apiKey: AuthenticatedApiKey,
  body: JsonObject,
): Promise<FilePin | undefined> {
  const references = collectFileReferences(body);
  if (!references.length) return undefined;
  const rows = await db<ReferenceRow[]>`
    SELECT f.file_id, f.channel_id, f.channel_key_id, f.bytes::text AS bytes, f.mime
    FROM public.provider_files f
    WHERE f.organization_id = ${apiKey.organizationId}::uuid
      AND f.file_id = ANY(${db.array(
        references.map(({ id }) => id),
        "TEXT",
      )}::text[])
      AND ${visibleToKey(db, apiKey)}
  `;
  const owned = new Map(rows.map((row) => [row.file_id, row]));
  let inputTokens = 0;
  for (const { id, readByModel } of references) {
    const row = owned.get(id);
    if (!row) throw fileNotFound(id);
    if (readByModel) inputTokens += estimateFileTokens(row);
  }
  const [first] = rows;
  if (rows.some((row) => row.channel_key_id !== first!.channel_key_id))
    throw new GatewayError(
      400,
      "files_on_different_channels",
      "The referenced files are stored in different provider accounts. Upload them again with the same model",
    );
  return {
    channelId: first!.channel_id,
    channelKeyId: first!.channel_key_id,
    inputTokens,
  };
}

async function findFile(
  deps: GatewayDeps,
  apiKey: AuthenticatedApiKey,
  fileId: string,
  containerId: string | undefined,
): Promise<{ file: UpstreamFile; upstream: ChannelUpstream }> {
  const [row] = await deps.db<FileRow[]>`
    SELECT f.file_id, f.container_id, f.channel_id, f.channel_key_id
    FROM public.provider_files f
    WHERE f.organization_id = ${apiKey.organizationId}::uuid
      AND f.file_id = ${fileId}
      AND ${visibleToKey(deps.db, apiKey)}
  `;
  const matches =
    row &&
    (containerId === undefined ||
      (row.container_id === null
        ? CONVERTED_CONTAINER.test(containerId)
        : row.container_id === containerId));
  const upstream = matches
    ? await resolveChannelUpstream(deps, row.channel_id, row.channel_key_id)
    : null;
  if (!row || !upstream) throw fileNotFound(fileId);
  return { file: { id: row.file_id, containerId: row.container_id }, upstream };
}

export async function readProviderFile(
  deps: GatewayDeps,
  apiKey: AuthenticatedApiKey,
  fileId: string,
  containerId: string | undefined,
  signal: AbortSignal,
): Promise<FileDetails> {
  const { file, upstream } = await findFile(deps, apiKey, fileId, containerId);
  return readDetails(deps, upstream, file, signal);
}

export async function downloadProviderFile(
  deps: GatewayDeps,
  apiKey: AuthenticatedApiKey,
  fileId: string,
  containerId: string | undefined,
  signal: AbortSignal,
): Promise<Response> {
  const { file, upstream } = await findFile(deps, apiKey, fileId, containerId);
  const response = await requestFile(deps, upstream, file, {
    method: "GET",
    content: true,
    signal,
  });
  await requireSuccess(response, fileId);
  const length = response.headers.get("content-length");
  const encoded = response.headers.has("content-encoding");
  return new Response(response.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-disposition": "attachment",
      ...(length && !encoded ? { "content-length": length } : {}),
    },
  });
}

export async function deleteProviderFile(
  deps: GatewayDeps,
  apiKey: AuthenticatedApiKey,
  fileId: string,
  containerId: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  const { file, upstream } = await findFile(deps, apiKey, fileId, containerId);
  const response = await requestFile(deps, upstream, file, { method: "DELETE", signal });
  if (response.status !== 404) await requireSuccess(response, fileId);
  await response.body?.cancel().catch(() => undefined);
  await deps.db`
    DELETE FROM public.provider_files
    WHERE organization_id = ${apiKey.organizationId}::uuid AND file_id = ${fileId}
  `;
}

export function describeFile(
  file: FileDetails,
  format: "container" | "messages" | "openai",
  containerId?: string,
): JsonObject {
  const { id, name, bytes, mime, createdAt, downloadable, purpose } = file;
  if (format === "container")
    return {
      id,
      object: "container.file",
      created_at: createdAt,
      bytes,
      container_id: containerId,
      path: `/mnt/data/${name}`,
      source: "assistant",
    };
  if (format === "messages")
    return {
      id,
      type: "file",
      filename: name,
      mime_type: mime,
      size_bytes: bytes,
      created_at: new Date(createdAt * 1000).toISOString(),
      downloadable,
    };
  return {
    id,
    object: "file",
    bytes,
    created_at: createdAt,
    filename: name,
    purpose,
  };
}
