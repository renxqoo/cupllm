import type { RequestDecodeContext } from "../ir/request-codec.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import { compatDroppedFields, requestFields } from "../policy/fields.ts";
import { object } from "../../values/errors.ts";

type JsonObject = Record<string, unknown>;

export function checkRequestFields(
  body: JsonObject,
  protocol: Protocol,
  { mode, recordDrop, unsupported }: RequestDecodeContext,
  extra: { diagnostic?: string | undefined; accepted?: readonly string[] } = {},
): void {
  for (const key of Object.keys(body)) {
    if (body[key] === null || requestFields[protocol].has(key)) continue;
    if (key === extra.diagnostic) recordDrop(key);
    else if (mode === "strict") unsupported(key);
    else if (extra.accepted?.includes(key)) continue;
    else if (compatDroppedFields[protocol].has(key)) recordDrop(key);
    else unsupported(key);
  }
}

export function readOpenAIOptions(body: JsonObject, ctx: RequestDecodeContext): void {
  const { result, unsupported, lossy } = ctx;
  if (body.stream_options)
    for (const key of Object.keys(object(body.stream_options)))
      if (key !== "include_usage") lossy(`stream_options.${key}`);
  if (body.store === true) unsupported("stored response continuation");
  if (body.store !== undefined && body.store !== null && body.store !== false) unsupported("store");
  const { prompt_cache_key: cacheKey, parallel_tool_calls: parallel } = body;
  if (cacheKey !== undefined) {
    if (typeof cacheKey !== "string" && cacheKey !== null) return unsupported("prompt_cache_key");
    result.promptCacheKey = cacheKey;
  }
  if (parallel !== undefined && parallel !== null) {
    if (typeof parallel !== "boolean") return unsupported("parallel_tool_calls");
    result.parallelToolCalls = parallel;
  }
}
