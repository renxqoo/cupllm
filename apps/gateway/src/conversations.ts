import { conversationItem, parseProviderJson, stringifyExact } from "@gateway/ai";
import { object } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import { fastUuidV7 } from "@gateway/db";
import { decryptWithKeyring, encryptWithKeyring } from "@gateway/runtime";
import type { SQL } from "bun";
import { visibleToKey, type AuthenticatedApiKey } from "./auth.ts";
import { GatewayAccessError } from "./rate-limit-headers.ts";
import type { GatewayDeps } from "./inference/types.ts";

type JsonObject = Record<string, unknown>;
type StorageDeps = Pick<GatewayDeps, "db" | "config">;
type ConversationRow = { id: string; metadata: string; created_at: Date };
type ItemRow = { id: string; payload: string };

export type StoredItem = { readonly id: string; readonly item: JsonObject };

const MAX_NEW_ITEMS = 20;
const CONVERSATION_OVERHEAD_BYTES = 1024;
const HEX_ID = /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/;
const itemPrefixes: Readonly<Record<string, string>> = {
  message: "msg",
  function_call: "fc",
  function_call_output: "fco",
  reasoning: "rs",
};

function parseId(id: string, prefix: RegExp): string | undefined {
  const separator = id.lastIndexOf("_");
  if (separator < 0 || !prefix.test(id.slice(0, separator))) return undefined;
  return HEX_ID.exec(id.slice(separator + 1))
    ?.slice(1)
    .join("-");
}

export function publicConversationId(uuid: string): string {
  return `conv_${uuid.replaceAll("-", "")}`;
}

function publicItemId(uuid: string, item: JsonObject): string {
  return `${itemPrefixes[String(item.type)] ?? "item"}_${uuid.replaceAll("-", "")}`;
}

function notFound(id: string): GatewayError {
  return new GatewayError(404, "conversation_not_found", `Conversation ${id} was not found`);
}

function itemNotFound(id: string): GatewayError {
  return new GatewayError(404, "conversation_item_not_found", `Item ${id} was not found`);
}

const metadataScope = (id: string) => `conversation:${id}`;
const itemScope = (conversationId: string, id: string) =>
  `conversation_item:${conversationId}:${id}`;

function readMetadata(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  const invalid = () =>
    new GatewayError(
      400,
      "invalid_request",
      "metadata must have at most 16 string values, with keys up to 64 and values up to 512 characters",
    );
  if (typeof value !== "object" || Array.isArray(value)) throw invalid();
  const entries = Object.entries(value);
  if (
    entries.length > 16 ||
    entries.some(
      ([key, entry]) => key.length > 64 || typeof entry !== "string" || entry.length > 512,
    )
  )
    throw invalid();
  return Object.fromEntries(entries);
}

export function readNewItems(value: unknown): JsonObject[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_NEW_ITEMS)
    throw new GatewayError(
      400,
      "invalid_request",
      `items must be an array of at most ${MAX_NEW_ITEMS} items`,
    );
  return value.map(conversationItem);
}

function describe({ config }: StorageDeps, row: ConversationRow): JsonObject {
  const metadata = decryptWithKeyring(
    row.metadata,
    config.encryptionKeyring,
    metadataScope(row.id),
  );
  return {
    id: publicConversationId(row.id),
    object: "conversation",
    created_at: Math.floor(new Date(row.created_at).getTime() / 1000),
    metadata: JSON.parse(metadata),
  };
}

function describeItem({ id, item }: StoredItem): JsonObject {
  const hasStatus = item.type === "message" || item.type === "function_call";
  return {
    ...(hasStatus && item.status === undefined ? { status: "completed" } : {}),
    ...item,
    id: publicItemId(id, item),
  };
}

function requireStorage({ config }: StorageDeps): void {
  if (config.responseStoreTtlDays <= 0)
    throw new GatewayError(
      400,
      "response_storage_disabled",
      "Conversations require response storage, which this gateway has turned off",
    );
}

export async function findConversation(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
): Promise<ConversationRow> {
  requireStorage(deps);
  const id = parseId(publicId, /^conv$/);
  if (!id) throw notFound(publicId);
  const [row] = await deps.db<ConversationRow[]>`
    SELECT c.id, c.metadata, c.created_at
    FROM public.conversations c
    WHERE c.id = ${id}::uuid
      AND c.organization_id = ${apiKey.organizationId}::uuid
      AND ${visibleToKey(deps.db, apiKey)}
  `;
  if (!row) throw notFound(publicId);
  return row;
}

function decryptItem({ config }: StorageDeps, conversationId: string, row: ItemRow): StoredItem {
  const payload = decryptWithKeyring(
    row.payload,
    config.encryptionKeyring,
    itemScope(conversationId, row.id),
  );
  return { id: row.id, item: object(parseProviderJson(payload)) };
}

async function storedBytes(db: SQL, organizationId: string): Promise<number> {
  const [row] = await db<{ bytes: number }[]>`
    SELECT coalesce(sum(bytes + ${CONVERSATION_OVERHEAD_BYTES}), 0)::float8 AS bytes
    FROM public.conversations
    WHERE organization_id = ${organizationId}::uuid
  `;
  return row!.bytes;
}

function storageFull(used: number, limit: number): GatewayAccessError {
  return new GatewayAccessError(
    403,
    "conversation_storage_full",
    "The organization has used all its conversation storage. Delete conversations to free space",
    { extra: { details: { used_bytes: used, limit_bytes: limit } } },
  );
}

export async function requireConversationSpace(
  { db, config }: StorageDeps,
  organizationId: string,
): Promise<void> {
  const limit = config.conversationStorageBytes;
  if (limit === 0) return;
  const used = await storedBytes(db, organizationId);
  if (used >= limit) throw storageFull(used, limit);
}

async function enforceStorageLimit(
  tx: SQL,
  { config }: StorageDeps,
  organizationId: string,
): Promise<void> {
  const limit = config.conversationStorageBytes;
  if (limit === 0) return;
  await tx`SELECT pg_advisory_xact_lock(hashtextextended('conversations:' || ${organizationId}, 0))`;
  const used = await storedBytes(tx, organizationId);
  if (used > limit) throw storageFull(used, limit);
}

export async function appendConversationItems(
  tx: SQL,
  { config }: Pick<StorageDeps, "config">,
  conversationId: string,
  items: readonly JsonObject[],
): Promise<StoredItem[]> {
  const [locked] = await tx<{ id: string }[]>`
    SELECT id FROM public.conversations WHERE id = ${conversationId}::uuid FOR UPDATE
  `;
  if (!locked) throw notFound(publicConversationId(conversationId));
  const stored: StoredItem[] = [];
  let bytes = 0;
  for (const item of items) {
    const id = fastUuidV7();
    const payload = encryptWithKeyring(
      stringifyExact(item),
      config.encryptionKeyring,
      itemScope(conversationId, id),
    );
    await tx`
      INSERT INTO public.conversation_items (id, conversation_id, payload)
      VALUES (${id}::uuid, ${conversationId}::uuid, ${payload})
    `;
    bytes += Buffer.byteLength(payload);
    stored.push({ id, item });
  }
  await tx`
    UPDATE public.conversations SET bytes = bytes + ${bytes}::bigint
    WHERE id = ${conversationId}::uuid
  `;
  return stored;
}

export async function loadConversationItems(
  deps: StorageDeps,
  conversationId: string,
): Promise<JsonObject[]> {
  const [size] = await deps.db<{ bytes: number }[]>`
    SELECT coalesce(sum(octet_length(payload)), 0)::float8 AS bytes
    FROM public.conversation_items
    WHERE conversation_id = ${conversationId}::uuid
  `;
  if (size!.bytes > deps.config.maxBodyBytes * 2)
    throw new GatewayError(
      413,
      "conversation_too_large",
      "The stored conversation exceeds the configured request size",
    );
  const rows = await deps.db<ItemRow[]>`
    SELECT id, payload
    FROM public.conversation_items
    WHERE conversation_id = ${conversationId}::uuid
    ORDER BY position
  `;
  return rows.map((row) => decryptItem(deps, conversationId, row).item);
}

export async function createConversation(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  body: JsonObject,
): Promise<JsonObject> {
  requireStorage(deps);
  const metadata = JSON.stringify(readMetadata(body.metadata));
  const items = readNewItems(body.items);
  const id = fastUuidV7();
  const payload = encryptWithKeyring(metadata, deps.config.encryptionKeyring, metadataScope(id));
  return deps.db.begin(async (tx) => {
    const [row] = await tx<ConversationRow[]>`
      INSERT INTO public.conversations (id, organization_id, api_key_id, metadata, bytes)
      VALUES (
        ${id}::uuid, ${apiKey.organizationId}::uuid, ${apiKey.id}::uuid, ${payload},
        ${Buffer.byteLength(payload)}::bigint
      )
      RETURNING id, metadata, created_at
    `;
    await appendConversationItems(tx, deps, id, items);
    await enforceStorageLimit(tx, deps, apiKey.organizationId);
    return describe(deps, row!);
  });
}

export async function readConversation(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
): Promise<JsonObject> {
  return describe(deps, await findConversation(deps, apiKey, publicId));
}

export async function updateConversation(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
  body: JsonObject,
): Promise<JsonObject> {
  const metadata = JSON.stringify(readMetadata(body.metadata));
  const row = await findConversation(deps, apiKey, publicId);
  const payload = encryptWithKeyring(
    metadata,
    deps.config.encryptionKeyring,
    metadataScope(row.id),
  );
  return deps.db.begin(async (tx) => {
    const [locked] = await tx<{ size: number }[]>`
      SELECT octet_length(metadata) AS size FROM public.conversations
      WHERE id = ${row.id}::uuid FOR UPDATE
    `;
    if (!locked) throw notFound(publicId);
    const delta = Buffer.byteLength(payload) - locked.size;
    await tx`
      UPDATE public.conversations
      SET metadata = ${payload}, bytes = bytes + ${delta}::bigint
      WHERE id = ${row.id}::uuid
    `;
    if (delta > 0) await enforceStorageLimit(tx, deps, apiKey.organizationId);
    return describe(deps, { ...row, metadata: payload });
  });
}

export async function deleteConversation(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
): Promise<JsonObject> {
  const { id } = await findConversation(deps, apiKey, publicId);
  await deps.db`DELETE FROM public.conversations WHERE id = ${id}::uuid`;
  return { id: publicId, object: "conversation.deleted", deleted: true };
}

export async function createConversationItems(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
  body: JsonObject,
): Promise<JsonObject[]> {
  const items = readNewItems(body.items);
  if (items.length === 0)
    throw new GatewayError(400, "invalid_request", "items must contain at least one item");
  const { id } = await findConversation(deps, apiKey, publicId);
  const stored = await deps.db.begin(async (tx) => {
    const added = await appendConversationItems(tx, deps, id, items);
    await enforceStorageLimit(tx, deps, apiKey.organizationId);
    return added;
  });
  return stored.map(describeItem);
}

export async function listConversationItems(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
  page: { limit: number; order: "asc" | "desc"; after: string | undefined },
): Promise<{ items: JsonObject[]; hasMore: boolean }> {
  const { id } = await findConversation(deps, apiKey, publicId);
  let after: string | null = null;
  if (page.after !== undefined) {
    const itemId = parseId(page.after, /^[a-z]+$/);
    const [cursor] = itemId
      ? await deps.db<{ position: string }[]>`
          SELECT position::text AS position
          FROM public.conversation_items
          WHERE id = ${itemId}::uuid AND conversation_id = ${id}::uuid
        `
      : [];
    if (!cursor)
      throw new GatewayError(400, "invalid_request", "after does not match a conversation item");
    after = cursor.position;
  }
  const rows =
    page.order === "asc"
      ? await deps.db<ItemRow[]>`
          SELECT id, payload
          FROM public.conversation_items
          WHERE conversation_id = ${id}::uuid
            AND (${after}::bigint IS NULL OR position > ${after}::bigint)
          ORDER BY position
          LIMIT ${page.limit + 1}
        `
      : await deps.db<ItemRow[]>`
          SELECT id, payload
          FROM public.conversation_items
          WHERE conversation_id = ${id}::uuid
            AND (${after}::bigint IS NULL OR position < ${after}::bigint)
          ORDER BY position DESC
          LIMIT ${page.limit + 1}
        `;
  return {
    items: rows.slice(0, page.limit).map((row) => describeItem(decryptItem(deps, id, row))),
    hasMore: rows.length > page.limit,
  };
}

export async function readConversationItem(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
  publicItem: string,
): Promise<JsonObject> {
  const { id } = await findConversation(deps, apiKey, publicId);
  const itemId = parseId(publicItem, /^[a-z]+$/);
  const [row] = itemId
    ? await deps.db<ItemRow[]>`
        SELECT id, payload
        FROM public.conversation_items
        WHERE id = ${itemId}::uuid AND conversation_id = ${id}::uuid
      `
    : [];
  if (!row) throw itemNotFound(publicItem);
  return describeItem(decryptItem(deps, id, row));
}

export async function deleteConversationItem(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
  publicItem: string,
): Promise<JsonObject> {
  const conversation = await findConversation(deps, apiKey, publicId);
  const itemId = parseId(publicItem, /^[a-z]+$/);
  if (!itemId) throw itemNotFound(publicItem);
  await deps.db.begin(async (tx) => {
    await tx`SELECT id FROM public.conversations WHERE id = ${conversation.id}::uuid FOR UPDATE`;
    const [deleted] = await tx<{ bytes: number }[]>`
      DELETE FROM public.conversation_items
      WHERE id = ${itemId}::uuid AND conversation_id = ${conversation.id}::uuid
      RETURNING octet_length(payload) AS bytes
    `;
    if (!deleted) throw itemNotFound(publicItem);
    await tx`
      UPDATE public.conversations SET bytes = bytes - ${deleted.bytes}::bigint
      WHERE id = ${conversation.id}::uuid
    `;
  });
  return describe(deps, conversation);
}
