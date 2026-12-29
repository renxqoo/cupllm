import { ModelError } from "../../values/errors.ts";
import type { Usage, UsageCachePartition, UsageDialect } from "../../values/vocabulary.ts";
import { copyExact } from "../wire/json.ts";
import { asRecord, validateUsageObject } from "./cache.ts";
import { geminiOutputTokens } from "./evidence.ts";
import { providerInputs, retainInputEvidence } from "./input.ts";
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
  const formatted = counts.reduce((sum, count) => sum + BigInt(count), 0n).toString();
  return formatted.length <= 38 ? formatted : undefined;
}

function readComponentTotals(
  raw: Record<string, unknown>,
  kind: UsageDialect,
  priorGeminiReasoning?: string,
): Usage | undefined {
  const input =
    kind === "gemini"
      ? sumQuantities(raw, ["promptTokenCount", "toolUsePromptTokenCount"], "input_tokens")
      : (sumQuantities(raw, ["input_tokens"], "input_tokens") ??
        sumQuantities(raw, ["prompt_tokens"], "input_tokens"));
  let output: string | undefined;
  let reasoning: string | undefined;
  let hasFrameReasoning = false;
  if (kind === "gemini") {
    const candidates = attemptUsage(() =>
      readUsageQuantity(raw, "candidatesTokenCount", "output_tokens"),
    );
    const frameThoughts = attemptUsage(() =>
      readUsageQuantity(raw, "thoughtsTokenCount", "reasoning_tokens"),
    );
    hasFrameReasoning = frameThoughts !== undefined;
    reasoning = frameThoughts ?? priorGeminiReasoning;
    const total = attemptUsage(() => readUsageQuantity(raw, "totalTokenCount", "output_tokens"));
    output =
      candidates !== undefined
        ? attemptUsage(() => geminiOutputTokens(candidates, reasoning, input, total))
        : undefined;
  } else {
    output =
      sumQuantities(raw, ["output_tokens"], "output_tokens") ??
      sumQuantities(raw, ["completion_tokens"], "output_tokens");
    if (kind === "openai" && output !== undefined) {
      const details =
        asRecord(raw.completion_tokens_details) ?? asRecord(raw.output_tokens_details);
      const openAIReasoning =
        details &&
        attemptUsage(() => readUsageQuantity(details, "reasoning_tokens", "reasoning_tokens"));
      if (openAIReasoning !== undefined && BigInt(openAIReasoning) <= BigInt(output)) {
        reasoning = openAIReasoning;
        hasFrameReasoning = true;
      }
    }
  }
  if (input === undefined && output === undefined && !hasFrameReasoning) return undefined;
  return {
    ...(input === undefined ? {} : { input_tokens: input }),
    ...(output === undefined ? {} : { output_tokens: output }),
    ...(reasoning === undefined ? {} : { reasoning_tokens: reasoning }),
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
    const formatted = (separate ? output + reasoning : reasoning).toString();
    if (formatted.length <= 38) raw[field] = formatted;
  }
}

function maxDecimal(first: string | undefined, second: string | undefined): string | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return BigInt(first) >= BigInt(second) ? first : second;
}

export function preferReliableUsage(
  fallback: Usage | undefined,
  reliable: Usage | undefined,
): Usage | undefined {
  if (!fallback || !reliable) return reliable ?? fallback;
  const merged = attemptUsage(() => validateUsageObject({ ...fallback, ...reliable }));
  if (!merged) return reliable;
  return retainInputEvidence(providerInputs.has(reliable) ? reliable : fallback, merged);
}

export function recoverFrameUsage(
  body: Record<string, unknown>,
  kind: UsageDialect,
  cachePartition?: UsageCachePartition,
  priorGeminiReasoning?: string,
): { usage: Usage | undefined; hasFrameThoughts: boolean } {
  if (kind === "custom") return { usage: undefined, hasFrameThoughts: false };
  const field = kind === "gemini" ? "usageMetadata" : "usage";
  const container = usageContainer(body, field);
  if (!container) return { usage: undefined, hasFrameThoughts: false };
  const raw = asRecord(container[field])!;
  const components = copyExact(raw, { ...raw });
  if (kind === "openai") {
    countReasoningAsOutput(components);
    delete components[TOTAL_FIELDS.openai];
  } else if (
    kind === "gemini" &&
    !attemptUsage(() => readUsageQuantity(components, TOTAL_FIELDS.gemini, "output_tokens"))
  ) {
    delete components[TOTAL_FIELDS.gemini];
  }
  const hasFrameThoughts =
    kind === "gemini" &&
    attemptUsage(() => readUsageQuantity(components, "thoughtsTokenCount", "reasoning_tokens")) !==
      undefined;
  const geminiSeed =
    kind === "gemini" && priorGeminiReasoning !== undefined
      ? ({ reasoning_tokens: priorGeminiReasoning } satisfies Usage)
      : undefined;
  const usage =
    attemptUsage(() =>
      extractUsage({ ...container, [field]: components }, kind, geminiSeed, cachePartition),
    ) ?? readComponentTotals(components, kind, priorGeminiReasoning);
  return { usage, hasFrameThoughts };
}

export function recoverUsage(
  body: Record<string, unknown>,
  kind: UsageDialect,
  previous?: Usage,
  cachePartition?: UsageCachePartition,
): Usage | undefined {
  const { usage: current } = recoverFrameUsage(
    body,
    kind,
    cachePartition,
    kind === "gemini" ? previous?.reasoning_tokens : undefined,
  );
  if (!current) return previous;
  const maxOutput = maxDecimal(previous?.output_tokens, current.output_tokens);
  const monotonicCurrent =
    maxOutput !== undefined && current.output_tokens !== maxOutput
      ? retainInputEvidence(current, { ...current, output_tokens: maxOutput })
      : current;
  if (kind !== "anthropic" && monotonicCurrent.input_tokens !== undefined)
    return preferReliableUsage(
      previous?.output_tokens === undefined ? undefined : { output_tokens: previous.output_tokens },
      monotonicCurrent,
    );
  return preferReliableUsage(previous, monotonicCurrent);
}
