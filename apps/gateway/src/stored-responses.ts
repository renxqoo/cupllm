import { reportSystemEvent } from "@gateway/db";
import {
  continueResponseRequest,
  conversationItem,
  createStoredResponseStream,
  parseProviderJson,
  readResponseContinuation,
  responseInputItems,
  storedTurnItems,
  storeUnaryResponse,
  stringifyExact,
  type StoredResponseIdentity,
  type StoredTurn,
} from "@gateway/ai";
import { object } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import { decryptWithKeyring, encryptWithKeyring } from "@gateway/runtime";
import type { SQL } from "bun";
import { visibleToKey, type AuthenticatedApiKey } from "./auth.ts";
import {
  appendConversationItems,
  findConversation,
  loadConversationItems,
  publicConversationId,
  requireConversationSpace,
} from "./conversations.ts";
import { isJsonContentType } from "./inference/response-headers.ts";
import type { GatewayDeps, StoredTurnPlan } from "./inference/types.ts";
import { createOutageRetry } from "./outage-retry.ts";

type JsonObject = Record<string, unknown>;
export type StorageDeps = Pick<GatewayDeps, "db" | "config">;
type ChainRow = { id: string; previous_id: string | null; depth: number; total_bytes: number };

const MAX_CHAIN_LENGTH = 1_000;
const RESPONSE_ID = /^resp_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/;

export function publicResponseId(uuid: string): string {
  return `resp_${uuid.replaceAll("-", "")}`;
}

export function parseResponseId(id: string): string | undefined {
  return RESPONSE_ID.exec(id)?.slice(1).join("-");
}

function payloadScope(organizationId: string, id: string): string {
  return `stored_response:${organizationId}:${id}`;
}

async function loadChain(
  { db, config }: StorageDeps,
  apiKey: AuthenticatedApiKey,
  id: string,
): Promise<ChainRow[]> {
  const { organizationId } = apiKey;
  return db<ChainRow[]>`
    WITH RECURSIVE visible AS NOT MATERIALIZED (
      SELECT r.id, r.previous_id, octet_length(r.payload)::bigint AS bytes
      FROM public.stored_responses r
      WHERE r.organization_id = ${organizationId}::uuid
        AND r.expires_at > now()
        AND r.retained
        AND r.status IN ('completed', 'incomplete')
        AND ${visibleToKey(db, apiKey)}
    ),
    chain AS (
      SELECT id, previous_id, 1 AS depth, bytes AS total_bytes
      FROM visible
      WHERE id = ${id}::uuid
      UNION ALL
      SELECT parent.id, parent.previous_id, chain.depth + 1, chain.total_bytes + parent.bytes
      FROM chain
      JOIN visible parent ON parent.id = chain.previous_id
      WHERE chain.depth < ${MAX_CHAIN_LENGTH}
        AND chain.total_bytes <= ${config.maxBodyBytes * 2}
    )
    SELECT id, previous_id, depth, total_bytes::float8 AS total_bytes
    FROM chain
    ORDER BY depth DESC
  `;
}

export function decryptTurn(
  { config }: Pick<StorageDeps, "config">,
  organizationId: string,
  { id, payload }: { id: string; payload: string },
): StoredTurn {
  const turn = object(
    parseProviderJson(
      decryptWithKeyring(payload, config.encryptionKeyring, payloadScope(organizationId, id)),
    ),
  );
  return { input: responseInputItems(turn.input), response: object(turn.response) };
}

export function encryptTurn(
  { config }: Pick<StorageDeps, "config">,
  organizationId: string,
  id: string,
  { input, response }: StoredTurn,
): string {
  return encryptWithKeyring(
    `{"input":${stringifyExact(input)},"response":${stringifyExact(response)}}`,
    config.encryptionKeyring,
    payloadScope(organizationId, id),
  );
}

async function loadTurns(
  deps: StorageDeps,
  organizationId: string,
  ids: readonly string[],
): Promise<StoredTurn[]> {
  const { db } = deps;
  const rows = await db<{ id: string; payload: string }[]>`
    SELECT id, payload
    FROM public.stored_responses
    WHERE organization_id = ${organizationId}::uuid
      AND id = ANY(${db.array([...ids], "UUID")}::uuid[])
  `;
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => {
    const row = byId.get(id);
    if (!row) throw responseNotFound(publicResponseId(id));
    return decryptTurn(deps, organizationId, row);
  });
}

export function responseNotFound(id: string): GatewayError {
  return new GatewayError(404, "response_not_found", `Response ${id} was not found`);
}

async function loadConversation(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  responseId: string,
): Promise<{ ids: string[]; turns: StoredTurn[] }> {
  const notFound = () =>
    new GatewayError(
      400,
      "previous_response_not_found",
      `Previous response ${responseId} was not found, or an earlier turn of it was deleted or expired`,
    );
  const id = parseResponseId(responseId);
  if (!id) throw notFound();
  const chain = await loadChain(deps, apiKey, id);
  if (chain.length === 0) throw notFound();
  const total = Math.max(...chain.map((row) => row.total_bytes));
  if (total > deps.config.maxBodyBytes * 2 || chain[0]!.depth >= MAX_CHAIN_LENGTH)
    throw new GatewayError(
      413,
      "conversation_too_large",
      "The stored conversation exceeds the configured request size",
    );
  if (chain[0]!.previous_id !== null) throw notFound();
  const ids = chain.map((row) => row.id);
  return { ids, turns: await loadTurns(deps, apiKey.organizationId, ids) };
}

async function loadHistory(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  previousResponseId: string,
): Promise<{ ids: string[]; turns: StoredTurn[] }> {
  const history = await loadConversation(deps, apiKey, previousResponseId);
  if (history.turns.some(({ response }) => response.conversation))
    throw new GatewayError(
      400,
      "invalid_request",
      "The previous response belongs to a conversation. Send that conversation instead",
    );
  return history;
}

export async function prepareStoredTurn(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  source: JsonObject,
  { requestId, zeroRetention }: { requestId: string; zeroRetention: boolean },
): Promise<{ body: JsonObject; plan: StoredTurnPlan | undefined }> {
  const { previousResponseId, conversationId, background, store, body } =
    readResponseContinuation(source);
  const enabled = deps.config.responseStoreTtlDays > 0;
  const required =
    previousResponseId !== undefined
      ? "previous_response_id"
      : conversationId !== undefined
        ? "conversation"
        : background
          ? "background"
          : undefined;
  if (required && !enabled)
    throw new GatewayError(
      400,
      "response_storage_disabled",
      `${required} requires response storage, which this gateway has turned off`,
    );
  if (zeroRetention && (conversationId !== undefined || background))
    throw new GatewayError(
      400,
      "invalid_request",
      `${required} stores data and cannot be used with zero data retention`,
    );
  const history =
    previousResponseId === undefined
      ? undefined
      : await loadHistory(deps, apiKey, previousResponseId);
  const conversation =
    conversationId === undefined
      ? undefined
      : (await findConversation(deps, apiKey, conversationId)).id;
  if (conversation) await requireConversationSpace(deps, apiKey.organizationId);
  const turns = conversation
    ? [{ input: await loadConversationItems(deps, conversation), response: {} }]
    : history?.turns;
  const continued = turns && continueResponseRequest(body, turns);
  if (continued && Buffer.byteLength(stringifyExact(continued.body)) > deps.config.maxBodyBytes)
    throw new GatewayError(
      413,
      "conversation_too_large",
      "The stored conversation exceeds the configured request size",
    );
  const keeps = store && enabled && !zeroRetention;
  return {
    body: continued?.body ?? body,
    plan:
      keeps || conversation || background
        ? {
            id: requestId,
            previousId: history?.ids.at(-1) ?? null,
            ancestorIds: history?.ids ?? [],
            historyLength: continued?.historyLength ?? 0,
            conversationId: conversation ?? null,
            store: keeps,
            background,
          }
        : undefined,
  };
}

export function planIdentity(plan: StoredTurnPlan): StoredResponseIdentity {
  return {
    id: publicResponseId(plan.id),
    previousResponseId: plan.previousId === null ? null : publicResponseId(plan.previousId),
    conversationId: plan.conversationId === null ? null : publicConversationId(plan.conversationId),
    background: plan.background,
    store: plan.store,
  };
}

async function saveResponse(tx: SQL, input: SaveInput, payload: string): Promise<boolean> {
  const { deps, apiKey, plan, turn } = input;
  const { organizationId } = apiKey;
  const { responseStoreTtlDays } = deps.config;
  const rawStatus = turn.response.status;
  if (rawStatus !== undefined && rawStatus !== "completed" && rawStatus !== "incomplete") {
    return false;
  }
  const status = rawStatus === "incomplete" ? "incomplete" : "completed";
  if (plan.background) {
    const saved = await tx<{ id: string }[]>`
      UPDATE public.stored_responses
      SET payload = ${payload}, status = ${status}
      WHERE id = ${plan.id}::uuid AND status IN ('queued', 'in_progress')
      RETURNING id
    `;
    if (saved.length === 0) return false;
  } else if (plan.store) {
    await tx`
      INSERT INTO public.stored_responses
        (id, organization_id, api_key_id, previous_id, payload, expires_at, status)
      VALUES (
        ${plan.id}::uuid, ${organizationId}::uuid, ${apiKey.id}::uuid,
        ${plan.previousId}::uuid, ${payload},
        now() + make_interval(days => ${responseStoreTtlDays}), ${status}
      )
    `;
  }
  if (plan.ancestorIds.length)
    await tx`
      UPDATE public.stored_responses
      SET expires_at = now() + make_interval(days => ${responseStoreTtlDays})
      WHERE organization_id = ${organizationId}::uuid
        AND id = ANY(${tx.array([...plan.ancestorIds], "UUID")}::uuid[])
    `;
  return true;
}

type SaveInput = {
  deps: StorageDeps;
  apiKey: AuthenticatedApiKey;
  plan: StoredTurnPlan;
  turn: StoredTurn;
};

async function saveTurn(input: SaveInput): Promise<boolean> {
  const { deps, apiKey, plan, turn } = input;
  const payload = encryptTurn(deps, apiKey.organizationId, plan.id, turn);
  const attempt = () => writeTurn(input, payload);
  if (!plan.background) return attempt();
  let attempts = 0;
  return createOutageRetry()(async () => {
    attempts += 1;
    if (attempts > 1 && (await holdsPayload(deps, plan.id, payload))) return true;
    return attempt();
  });
}

async function holdsPayload({ db }: StorageDeps, id: string, payload: string): Promise<boolean> {
  const rows = await db<{ id: string }[]>`
    SELECT id FROM public.stored_responses WHERE id = ${id}::uuid AND payload = ${payload}
  `;
  return rows.length > 0;
}

async function writeTurn(input: SaveInput, payload: string): Promise<boolean> {
  const { deps, plan, turn } = input;
  return deps.db.begin(async (tx) => {
    if (!(await saveResponse(tx, input, payload))) return false;
    if (plan.conversationId)
      await appendConversationItems(
        tx,
        deps,
        plan.conversationId,
        storedTurnItems(turn).map(conversationItem),
      );
    return true;
  });
}

export async function attachStoredTurn(input: {
  deps: StorageDeps;
  apiKey: AuthenticatedApiKey;
  plan: StoredTurnPlan;
  requestInput: unknown;
  response: Response;
}): Promise<Response> {
  const { deps, apiKey, plan, requestInput, response } = input;
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok || !response.body) return response;
  const identity = planIdentity(plan);
  const newItems = responseInputItems(requestInput).slice(plan.historyLength);
  const save = async (stored: JsonObject): Promise<boolean> => {
    try {
      return await saveTurn({ deps, apiKey, plan, turn: { input: newItems, response: stored } });
    } catch (error) {
      reportSystemEvent(deps.db, {
        service: "gateway",
        code: "response_store_failed",
        error,
        detail: { response_id: identity.id },
      });
      return false;
    }
  };
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  if (contentType.toLowerCase().includes("text/event-stream"))
    return new Response(response.body.pipeThrough(createStoredResponseStream(identity, save)), {
      status: response.status,
      headers,
    });
  if (!isJsonContentType(contentType)) return response;
  const body = await storeUnaryResponse(
    object(parseProviderJson(await response.text())),
    identity,
    save,
  );
  return new Response(stringifyExact(body), { status: response.status, headers });
}

export async function listStoredInputItems(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  responseId: string,
): Promise<JsonObject[]> {
  const id = parseResponseId(responseId);
  if (!id || (await loadChain(deps, apiKey, id)).length === 0) throw responseNotFound(responseId);
  const { ids, turns } = await loadConversation(deps, apiKey, responseId);
  return turns.flatMap((turn, position) => {
    const items = position === turns.length - 1 ? turn.input : storedTurnItems(turn);
    return items.map((item, index) => ({
      id: `item_${ids[position]!.replaceAll("-", "")}_${index}`,
      ...object(item),
    }));
  });
}

export async function deleteStoredResponse(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  responseId: string,
): Promise<void> {
  const id = parseResponseId(responseId);
  const deleted = id
    ? await deps.db<{ id: string }[]>`
        DELETE FROM public.stored_responses
        WHERE id = ${id}::uuid
          AND organization_id = ${apiKey.organizationId}::uuid
          AND expires_at > now()
          AND ${visibleToKey(deps.db, apiKey)}
        RETURNING id
      `
    : [];
  if (deleted.length === 0) throw responseNotFound(responseId);
}
