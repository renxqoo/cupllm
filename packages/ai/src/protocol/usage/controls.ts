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

function visitRecords(value: unknown, visit: (record: Body) => boolean): boolean {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const record = asRecord(value[i]);
      if (record && visit(record)) return true;
    }
    return false;
  }
  const record = asRecord(value);
  return record ? visit(record) : false;
}

export function visitCacheMarkOwners(body: Body, visit: (owner: Body) => boolean): void {
  if (visit(body)) return;
  if (
    body.tools !== undefined &&
    visitRecords(body.tools, (tool) => {
      if (visit(tool)) return true;
      return tool.function !== undefined && visitRecords(tool.function, visit);
    })
  ) {
    return;
  }
  const visitTurn = (item: Body): boolean => {
    if (visit(item)) return true;
    const content = item.content ?? item.parts;
    if (content === undefined || typeof content === "string") return false;
    return visitRecords(content, (part) => {
      if (visit(part)) return true;
      return (
        part.type === "tool_result" &&
        part.content !== undefined &&
        typeof part.content !== "string" &&
        visitRecords(part.content, visit)
      );
    });
  };
  if (
    body.system !== undefined &&
    typeof body.system !== "string" &&
    visitRecords(body.system, visitTurn)
  )
    return;
  if (body.messages !== undefined && visitRecords(body.messages, visitTurn)) return;
  if (
    body.input !== undefined &&
    typeof body.input !== "string" &&
    visitRecords(body.input, visitTurn)
  )
    return;
  if (body.contents !== undefined) visitRecords(body.contents, visitTurn);
}

export function requestedCacheWrites(body: Body): CacheWriteScope {
  let scope: CacheWriteScope = "none";
  visitCacheMarkOwners(body, (owner) => {
    const a = markScope(owner.cache_control);
    if (a === "any") {
      scope = "any";
      return true;
    }
    if (a === "5m") scope = "5m";
    const b = markScope(owner.prompt_cache_breakpoint);
    if (b === "any") {
      scope = "any";
      return true;
    }
    if (b === "5m") scope = "5m";
    return false;
  });
  return scope;
}
