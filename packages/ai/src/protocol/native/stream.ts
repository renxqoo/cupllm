import { attemptUsage } from "../usage/recover.ts";
import { hasIncludedPromptWrites } from "../usage/input.ts";
import { publicPromptTokens, publicUsage } from "../usage/public.ts";
import {
  openAIIncludedCacheWritePaths,
  openAILongCacheWritePaths,
  openAIUsageInputDetails,
  readUsageQuantity,
} from "../usage/usage.ts";
import { copyExact } from "../wire/json.ts";
import { encodeSSE, type SSEEvent } from "../wire/sse.ts";
import { deleteAtPath, getAtPath, setAtPath } from "../../provider/declarative.ts";
import { assertSafeFieldPath } from "../../provider/guards.ts";
import { isPlainObject } from "../../values/errors.ts";
import { type Protocol, type Usage, type UsageCachePartition } from "../../values/vocabulary.ts";

const MAX_SPLIT_CHAT_EVENT_CHARS = 64 * 1024;
const passthroughEncoder = new TextEncoder();
const EMPTY_OBJECT: Record<string, unknown> = Object.freeze({});

function readObject(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : EMPTY_OBJECT;
}

function restoreOpenAICacheDetail(
  source: "chat" | "responses",
  body: Record<string, unknown>,
  usage: Usage,
): boolean {
  const payload = source === "responses" ? readObject(body.response) : body;
  if (!isPlainObject(payload.usage)) return false;
  const key = openAIUsageInputDetails[source];
  const detail = readObject(payload.usage[key]);
  const parsed = attemptUsage(() => ({
    writes: readUsageQuantity(detail, "cache_write_tokens", "cache_write_tokens"),
    cached: readUsageQuantity(detail, "cached_tokens", "cached_input_tokens"),
    long: readUsageQuantity(
      readObject(detail.cache_write_tokens_details),
      "ttl_12h_tokens",
      "cache_write_12h_tokens",
    ),
  }));
  if (!parsed) return false;
  const { writes, cached, long } = parsed;
  if (
    writes === usage.cache_write_tokens &&
    cached === usage.cached_input_tokens &&
    long === usage.cache_write_12h_tokens
  )
    return false;
  const metered = readObject(publicUsage(usage, source)[key]);
  payload.usage = copyExact(payload.usage, {
    ...payload.usage,
    [key]: copyExact(detail, {
      ...detail,
      ...(usage.cached_input_tokens === undefined ? {} : { cached_tokens: metered.cached_tokens }),
      cache_write_tokens: metered.cache_write_tokens,
      ...(long === usage.cache_write_12h_tokens
        ? {}
        : { cache_write_tokens_details: metered.cache_write_tokens_details }),
    }),
  });
  return true;
}

function isCanonicalPassthroughWire(event: SSEEvent): boolean {
  if (event.canonicalWire === true) return true;
  const wire = event.wire;
  const len = wire.length;
  if (event.event === "message") {
    return (
      len >= 8 &&
      wire.startsWith("data: ") &&
      wire.charCodeAt(len - 1) === 10 &&
      wire.indexOf("\n") === len - 2
    );
  }
  const name = event.event;
  if (!name) return false;
  const nameLen = name.length;
  const dataStart = 7 + nameLen + 7;
  return (
    len >= dataStart + 2 &&
    wire.startsWith("event: ") &&
    wire.startsWith(name, 7) &&
    wire.startsWith("\ndata: ", 7 + nameLen) &&
    wire.charCodeAt(len - 1) === 10 &&
    wire.indexOf("\n", dataStart) === len - 2
  );
}

export function splitChatTerminalText(
  event: SSEEvent,
  body: Record<string, unknown>,
  model: string,
): [Uint8Array, Uint8Array] | undefined {
  if (
    event.event !== "message" ||
    event.id ||
    event.repaired ||
    event.stray ||
    event.data.length > MAX_SPLIT_CHAT_EVENT_CHARS ||
    !isCanonicalPassthroughWire(event) ||
    body.object !== "chat.completion.chunk" ||
    typeof body.id !== "string" ||
    !body.id ||
    typeof body.model !== "string" ||
    !body.model ||
    typeof body.created !== "number" ||
    body.created < 0 ||
    !Number.isSafeInteger(body.created) ||
    !Array.isArray(body.choices) ||
    body.choices.length !== 1 ||
    Object.keys(body).length !== 5
  )
    return;
  const choice = body.choices[0];
  if (
    !isPlainObject(choice) ||
    choice.index !== 0 ||
    choice.finish_reason !== "stop" ||
    !isPlainObject(choice.delta) ||
    Object.keys(choice).length !== 3
  )
    return;
  const { delta } = choice;
  if (
    typeof delta.content !== "string" ||
    !delta.content ||
    (delta.role !== undefined && delta.role !== "assistant") ||
    Object.keys(delta).length !== (delta.role === undefined ? 1 : 2)
  )
    return;
  return [
    encodeSSE({ ...body, model, choices: [{ ...choice, finish_reason: null }] }),
    encodeSSE({ ...body, model, choices: [{ ...choice, delta: {} }] }),
  ];
}

export type SameProtocolEventOptions = {
  chatCreated?: number | undefined;
  assignSequenceNumber?: ((body: Record<string, unknown>) => number) | undefined;
};

export function encodeSameProtocolEvent(
  source: Protocol,
  model: string,
  includeChatUsage: boolean,
  event: SSEEvent,
  body: Record<string, unknown>,
  meteredUsage?: Usage,
  options?: SameProtocolEventOptions,
): Uint8Array | undefined {
  let modified = false;
  if (source === "chat") {
    if (!includeChatUsage && Object.hasOwn(body, "usage")) {
      if (
        Array.isArray(body.choices) &&
        body.choices.length === 0 &&
        body.usage !== null &&
        body.usage !== undefined
      ) {
        return undefined;
      }
      delete body.usage;
      modified = true;
    }
    if (typeof body.object !== "string" || body.object.length === 0) {
      body.object = "chat.completion.chunk";
      modified = true;
    }
    if (typeof body.created !== "number" || !Number.isFinite(body.created)) {
      body.created = options?.chatCreated ?? Math.floor(Date.now() / 1000);
      modified = true;
    }
  }
  if (source === "responses" && options?.assignSequenceNumber) {
    const assigned = options.assignSequenceNumber(body);
    if (assigned !== body.sequence_number) {
      body.sequence_number = assigned;
      modified = true;
    }
  }
  if (source === "gemini" && Array.isArray(body.candidates)) {
    let candidatesChanged = false;
    const normalizedCandidates = body.candidates.map((cand) => {
      if (isPlainObject(cand) && !isPlainObject(cand.content)) {
        candidatesChanged = true;
        return copyExact(cand, { ...cand, content: { role: "model", parts: [] } });
      }
      return cand;
    });
    if (candidatesChanged) {
      body.candidates = normalizedCandidates;
      modified = true;
    }
  }
  if (
    meteredUsage &&
    hasIncludedPromptWrites(meteredUsage) &&
    (source === "chat" || source === "responses")
  )
    modified = restoreOpenAICacheDetail(source, body, meteredUsage) || modified;
  if (typeof body.model === "string" && body.model !== model) {
    body.model = model;
    modified = true;
  }
  if (
    isPlainObject(body.message) &&
    typeof body.message.model === "string" &&
    body.message.model !== model
  ) {
    body.message = copyExact(body.message, { ...body.message, model });
    modified = true;
  }
  if (body.response && isPlainObject(body.response)) {
    const respObj = body.response;
    const needsModel = typeof respObj.model === "string" && respObj.model !== model;
    const needsError = source === "responses" && !Object.hasOwn(respObj, "error");
    const needsMetadata = source === "responses" && !Object.hasOwn(respObj, "metadata");
    if (needsModel || needsError || needsMetadata) {
      body.response = copyExact(respObj, {
        ...respObj,
        ...(needsModel ? { model } : {}),
        ...(needsError ? { error: null } : {}),
        ...(needsMetadata ? { metadata: {} } : {}),
      });
      modified = true;
    }
  }
  return !modified && isCanonicalPassthroughWire(event)
    ? (event.wireBytes ?? passthroughEncoder.encode(event.wire))
    : encodeSSE(body, event.event === "message" ? undefined : event.event);
}

const chatUsageDetails = [
  ["prompt_tokens_details", "cached_tokens", "cached_input_tokens"],
  ["prompt_tokens_details", "audio_tokens", "audio_input_tokens"],
  ["prompt_tokens_details", "image_tokens", "image_input_tokens"],
  ["completion_tokens_details", "reasoning_tokens", "reasoning_tokens"],
  ["completion_tokens_details", "audio_tokens", "audio_output_tokens"],
  ["completion_tokens_details", "image_tokens", "image_output_tokens"],
] as const;

type CacheWriteMetric =
  | "cache_write_tokens"
  | "cache_write_5m_tokens"
  | "cache_write_1h_tokens"
  | "cache_write_12h_tokens";

type CompiledCacheWritePath = {
  readonly path: string;
  readonly parts: readonly string[];
  readonly parentParts: readonly string[];
  readonly leaf: string;
  readonly metric: CacheWriteMetric;
};

function compileCacheWritePath(path: string, metric: CacheWriteMetric): CompiledCacheWritePath {
  const parts = assertSafeFieldPath(path);
  return {
    path,
    parts,
    parentParts: parts.slice(0, -1),
    leaf: parts[parts.length - 1]!,
    metric,
  };
}

const DEFAULT_OPENAI_CACHE_WRITE_PATHS: readonly CompiledCacheWritePath[] = [
  ...openAIIncludedCacheWritePaths.map((path) => compileCacheWritePath(path, "cache_write_tokens")),
  ...openAILongCacheWritePaths.map((path) => compileCacheWritePath(path, "cache_write_12h_tokens")),
];

export function createNativeChatUsageTail(
  model: string,
  metersOpenAI: boolean,
  cachePartition?: UsageCachePartition,
  getCreated?: () => number,
) {
  const observedDetails = new Set<(typeof chatUsageDetails)[number][2]>();
  const writes = cachePartition?.writes;
  let configured: readonly CompiledCacheWritePath[] = DEFAULT_OPENAI_CACHE_WRITE_PATHS;
  if (metersOpenAI && writes) {
    const list: CompiledCacheWritePath[] = [...DEFAULT_OPENAI_CACHE_WRITE_PATHS];
    if (writes.total_fields) {
      for (let i = 0; i < writes.total_fields.length; i++) {
        list.push(compileCacheWritePath(writes.total_fields[i]!, "cache_write_tokens"));
      }
    }
    if (writes.ttl_5m_field !== undefined) {
      list.push(compileCacheWritePath(writes.ttl_5m_field, "cache_write_5m_tokens"));
    }
    if (writes.ttl_1h_field !== undefined) {
      list.push(compileCacheWritePath(writes.ttl_1h_field, "cache_write_1h_tokens"));
    }
    configured = list;
  }
  const observedWrites = new Map<string, CompiledCacheWritePath>();
  let identity: Record<string, unknown> | undefined;
  let pending: { body: Record<string, unknown>; event: SSEEvent; complete: boolean } | undefined;
  return {
    observe(event: SSEEvent, body: Record<string, unknown>, meteredFinal: boolean): boolean {
      if (!identity && typeof body.id === "string")
        identity = { id: body.id, created: body.created };
      const rawUsage = body.usage;
      if (!rawUsage) return false;
      if (isPlainObject(rawUsage)) {
        if (metersOpenAI) {
          for (let i = 0; i < configured.length; i++) {
            const entry = configured[i]!;
            if (getAtPath(rawUsage, entry.parts) !== undefined) {
              observedWrites.set(entry.path, entry);
            }
          }
          for (let i = 0; i < chatUsageDetails.length; i++) {
            const detail = chatUsageDetails[i]!;
            const group = rawUsage[detail[0]];
            if (isPlainObject(group)) {
              const quantity = group[detail[1]];
              if (quantity !== undefined && quantity !== null) observedDetails.add(detail[2]);
            }
          }
        }
        if (!Array.isArray(body.choices) || body.choices.length !== 0) return false;
        const complete =
          meteredFinal &&
          rawUsage.prompt_tokens !== undefined &&
          rawUsage.prompt_tokens !== null &&
          rawUsage.completion_tokens !== undefined &&
          rawUsage.completion_tokens !== null;
        if (complete || !pending?.complete) pending = { body, event, complete };
        return true;
      }
      if (!Array.isArray(body.choices) || body.choices.length !== 0) return false;
      if (!pending?.complete) pending = { body, event, complete: false };
      return true;
    },
    complete(usage: Usage | undefined, nativeFinalUsage: boolean): Uint8Array[] {
      let usageFrame: Uint8Array | undefined;
      const reported = readObject(pending?.body.usage);
      const cacheUpdates: [readonly string[], unknown][] = [];
      const nativeUsage = observedWrites.size > 0 ? publicUsage(usage, "messages") : EMPTY_OBJECT;
      const writeDetails = readObject(nativeUsage.cache_creation);
      const cacheValues = {
        cache_write_tokens: nativeUsage.cache_creation_input_tokens,
        cache_write_5m_tokens: writeDetails.ephemeral_5m_input_tokens,
        cache_write_1h_tokens: writeDetails.ephemeral_1h_input_tokens,
        cache_write_12h_tokens:
          usage?.cache_write_12h_tokens === undefined
            ? undefined
            : readObject(
                readObject(publicUsage(usage, "chat").prompt_tokens_details)
                  .cache_write_tokens_details,
              ).ttl_12h_tokens,
      };
      for (const entry of observedWrites.values()) {
        const prior = attemptUsage(() =>
          readUsageQuantity(
            readObject(getAtPath(reported, entry.parentParts)),
            entry.leaf,
            entry.metric,
          ),
        );
        if (prior === usage?.[entry.metric]) continue;
        cacheUpdates.push([
          entry.parts,
          usage?.[entry.metric] === undefined ? undefined : cacheValues[entry.metric],
        ]);
      }
      const missingDetails = chatUsageDetails.some(
        ([group, key, metric]) =>
          (observedDetails.has(metric) || usage?.[metric] !== undefined) &&
          attemptUsage(() => readUsageQuantity(readObject(reported[group]), key, metric)) !==
            usage?.[metric],
      );
      const missingPartition =
        cachePartition?.miss_field && !writes && usage?.cached_input_tokens === undefined;
      const staleCounts =
        metersOpenAI &&
        pending?.complete &&
        usage?.input_tokens !== undefined &&
        usage.output_tokens !== undefined &&
        (attemptUsage(() => readUsageQuantity(reported, "prompt_tokens", "input_tokens")) !==
          publicPromptTokens(usage).toString() ||
          attemptUsage(() => readUsageQuantity(reported, "completion_tokens", "output_tokens")) !==
            usage.output_tokens);
      if (
        usage?.output_tokens !== undefined &&
        (pending
          ? !pending.complete ||
            (missingPartition &&
              (reported.total_tokens === null || reported.total_tokens === undefined)) ||
            missingDetails ||
            staleCounts ||
            cacheUpdates.length > 0
          : !nativeFinalUsage)
      ) {
        const base = pending?.body ?? identity ?? EMPTY_OBJECT;
        const metered = publicUsage(usage, "chat");
        const merged = copyExact(reported, { ...reported, ...metered });
        for (const key of ["prompt_tokens_details", "completion_tokens_details"]) {
          const original = readObject(reported[key]);
          const details = copyExact(original, { ...original, ...readObject(metered[key]) });
          if (missingPartition) {
            if (key === "prompt_tokens_details") delete details.cached_tokens;
            if (key === "completion_tokens_details" && usage.reasoning_tokens === undefined)
              delete details.reasoning_tokens;
          }
          if (Object.keys(details).length) merged[key] = details;
          else delete merged[key];
        }
        for (const [parts, value] of cacheUpdates) {
          if (value === undefined) deleteAtPath(merged, parts);
          else setAtPath(merged, parts, value);
        }
        usageFrame = encodeSSE(
          copyExact(base, {
            ...base,
            model,
            object: "chat.completion.chunk",
            created:
              typeof base.created === "number" && Number.isFinite(base.created)
                ? base.created
                : (getCreated?.() ?? Math.floor(Date.now() / 1000)),
            choices: [],
            usage: merged,
          }),
        );
      } else if (pending) {
        usageFrame = encodeSameProtocolEvent(
          "chat",
          model,
          true,
          pending.event,
          pending.body,
          undefined,
          { chatCreated: getCreated?.() },
        );
      }
      const done = encodeSSE("[DONE]");
      return usageFrame ? [usageFrame, done] : [done];
    },
  };
}
