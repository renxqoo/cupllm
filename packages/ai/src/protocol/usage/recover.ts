import { ModelError } from "../../values/errors.ts";
import type { Usage, UsageCachePartition, UsageDialect } from "../../values/vocabulary.ts";
import { copyExact } from "../wire/json.ts";
import { asRecord, validateUsageObject } from "./cache.ts";
import { extractUsage, readUsageQuantity } from "./usage.ts";

const TOTAL_FIELDS = { gemini: "totalTokenCount", openai: "total_tokens" } as const;

export function isUsageConflict(error: unknown): error is ModelError {
  return (
    error instanceof ModelError &&
    (error.code === "usage_alias_conflict" || error.code === "invalid_upstream_usage")
  );
}

export function attemptUsage<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (isUsageConflict(error)) return undefined;
    throw error;
  }
}

function usageContainer(
  body: Record<string, unknown>,
  field: "usage" | "usageMetadata",
): Record<string, unknown> | undefined {
  for (const candidate of [asRecord(body.response), asRecord(body.message), body])
    if (candidate && asRecord(candidate[field])) return candidate;
  return undefined;
}

function sumQuantities(
  raw: Record<string, unknown>,
  fields: readonly string[],
  target: keyof Usage & ("input_tokens" | "output_tokens"),
): string | undefined {
  const counts = fields.flatMap(
    (field) => attemptUsage(() => readUsageQuantity(raw, field, target)) ?? [],
  );
  if (counts.length === 0) return undefined;
  return counts.reduce((sum, count) => sum + BigInt(count), 0n).toString();
}

function readComponentTotals(raw: Record<string, unknown>, kind: UsageDialect): Usage | undefined {
  const input =
    kind === "gemini"
      ? sumQuantities(raw, ["promptTokenCount", "toolUsePromptTokenCount"], "input_tokens")
      : (sumQuantities(raw, ["input_tokens"], "input_tokens") ??
        sumQuantities(raw, ["prompt_tokens"], "input_tokens"));
  const output =
    kind === "gemini"
      ? sumQuantities(raw, ["candidatesTokenCount", "thoughtsTokenCount"], "output_tokens")
      : (sumQuantities(raw, ["output_tokens"], "output_tokens") ??
        sumQuantities(raw, ["completion_tokens"], "output_tokens"));
  if (input === undefined && output === undefined) return undefined;
  return {
    ...(input === undefined ? {} : { input_tokens: input }),
    ...(output === undefined ? {} : { output_tokens: output }),
  };
}

const OUTPUT_FIELDS = [
  ["completion_tokens", "completion_tokens_details"],
  ["output_tokens", "output_tokens_details"],
] as const;

function countReasoningAsOutput(raw: Record<string, unknown>): void {
  const read = (source: Record<string, unknown> | undefined, field: string) => {
    const value = source && attemptUsage(() => readUsageQuantity(source, field, "output_tokens"));
    return value === undefined ? undefined : BigInt(value);
  };
  for (const [field, details] of OUTPUT_FIELDS) {
    const output = read(raw, field);
    const reasoning = read(asRecord(raw[details]), "reasoning_tokens");
    if (output === undefined || reasoning === undefined || reasoning <= output) continue;
    const input = read(raw, "prompt_tokens") ?? read(raw, "input_tokens");
    const separate =
      input !== undefined && read(raw, TOTAL_FIELDS.openai) === input + output + reasoning;
    raw[field] = (separate ? output + reasoning : reasoning).toString();
  }
}

export function preferReliableUsage(
  fallback: Usage | undefined,
  reliable: Usage | undefined,
): Usage | undefined {
  if (!fallback || !reliable) return reliable ?? fallback;
  return attemptUsage(() => validateUsageObject({ ...fallback, ...reliable })) ?? reliable;
}

export function recoverUsage(
  body: Record<string, unknown>,
  kind: UsageDialect,
  previous?: Usage,
  cachePartition?: UsageCachePartition,
): Usage | undefined {
  if (kind === "custom") return previous;
  const field = kind === "gemini" ? "usageMetadata" : "usage";
  const container = usageContainer(body, field);
  if (!container) return previous;
  const raw = asRecord(container[field])!;
  const components = copyExact(raw, { ...raw });
  if (kind === "openai") countReasoningAsOutput(components);
  if (kind !== "anthropic") delete components[TOTAL_FIELDS[kind]];
  const current =
    attemptUsage(() =>
      extractUsage({ ...container, [field]: components }, kind, undefined, cachePartition),
    ) ?? readComponentTotals(components, kind);
  if (!current) return previous;
  if (kind !== "anthropic" && current.input_tokens !== undefined)
    return preferReliableUsage(
      previous?.output_tokens === undefined ? undefined : { output_tokens: previous.output_tokens },
      current,
    );
  return preferReliableUsage(previous, current);
}
