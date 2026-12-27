import { optionalObject } from "../../values/errors.ts";
import type { CacheWriteScope } from "../../values/vocabulary.ts";
import { asRecord } from "./cache.ts";

export const CACHE_MARK_FIELDS = ["cache_control", "prompt_cache_breakpoint"] as const;

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null;
}

export function requestedThinking(body: Record<string, unknown>): "on" | "off" | "unset" {
  const generation = optionalObject(body.generationConfig ?? body.generation_config);
  const gemini = generation.thinkingConfig ?? generation.thinking_config;
  const { thinkingBudget, thinking_budget, thinkingLevel, thinking_level } = optionalObject(gemini);
  const controls: boolean[] = [];
  if (isSet(body.thinking)) controls.push(optionalObject(body.thinking).type === "disabled");
  if (isSet(body.reasoning_effort)) controls.push(body.reasoning_effort === "none");
  if (isSet(body.reasoning)) controls.push(optionalObject(body.reasoning).effort === "none");
  if (isSet(optionalObject(body.output_config).effort)) controls.push(false);
  if (isSet(gemini))
    controls.push(
      (thinkingBudget ?? thinking_budget) === 0 && !isSet(thinkingLevel ?? thinking_level),
    );
  if (controls.length === 0) return "unset";
  return controls.every(Boolean) ? "off" : "on";
}

function markScope(mark: unknown): CacheWriteScope {
  if (mark === undefined || mark === null) return "none";
  const { ttl } = asRecord(mark) ?? { ttl: "unknown" };
  return ttl === undefined || ttl === "5m" ? "5m" : "any";
}

type Body = Record<string, unknown>;

function* entries(value: unknown): Generator<Body> {
  for (const item of Array.isArray(value) ? value : [value]) {
    const record = asRecord(item);
    if (record) yield record;
  }
}

export function* cacheMarkOwners(body: Body): Generator<Body> {
  yield body;
  for (const tool of entries(body.tools)) {
    yield tool;
    yield* entries(tool.function);
  }
  for (const items of [body.system, body.messages, body.input, body.contents]) {
    for (const item of entries(items)) {
      yield item;
      for (const part of entries(item.content ?? item.parts)) {
        yield part;
        if (part.type === "tool_result") yield* entries(part.content);
      }
    }
  }
}

export function requestedCacheWrites(body: Body): CacheWriteScope {
  let scope: CacheWriteScope = "none";
  for (const owner of cacheMarkOwners(body)) {
    for (const field of CACHE_MARK_FIELDS) {
      const found = markScope(owner[field]);
      if (found === "any") return "any";
      if (found === "5m") scope = "5m";
    }
  }
  return scope;
}
