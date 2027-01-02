import { ModelError } from "../../values/errors.ts";
import type { Usage, UsageCachePartition, UsageDialect } from "../../values/vocabulary.ts";
import { copyExact } from "../wire/json.ts";
import {
  applyCacheWriteSnapshot,
  asRecord,
  cacheWriteUsage,
  clearCacheWriteUsage,
  validateUsageObject,
} from "./cache.ts";
import { measureDuration } from "./duration.ts";
import { geminiOutputTokens } from "./evidence.ts";
import { extractExtendedToolUsage } from "./extract.ts";
import { agree, quantity } from "./quantities.ts";
import { providerInputs, retainInputEvidence } from "./input.ts";
import { extractFrameUsage, readUsageQuantity } from "./usage.ts";

const TOTAL_FIELDS = { gemini: "totalTokenCount", openai: "total_tokens" } as const;

export function isUsageConflict(error: unknown): error is ModelError {
  return (
    error instanceof ModelError &&
    (error.code === "usage_alias_conflict" ||
      error.code === "invalid_upstream_usage" ||
      error.code === "invalid_numeric_literal" ||
      error.code === "numeric_limit")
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
  const base = { ...fallback };
  const writes = cacheWriteUsage(reliable);
  const merged = attemptUsage(() => {
    if (writes) applyCacheWriteSnapshot(base, writes);
    return validateUsageObject(Object.assign(base, reliable));
  });
  if (!merged) return reliable;
  return retainInputEvidence(providerInputs.has(reliable) ? reliable : fallback, merged);
}

export function recoverFrameUsage(
  body: Record<string, unknown>,
  kind: UsageDialect,
  cachePartition?: UsageCachePartition,
  previous?: Usage,
  geminiTerminal?: { total: string | undefined; hasOutput: boolean },
): { usage: Usage | undefined; hasFrameThoughts: boolean; geminiTotal?: string | undefined } {
  if (kind === "custom") return { usage: undefined, hasFrameThoughts: false };
  const field = kind === "gemini" ? "usageMetadata" : "usage";
  const container = usageContainer(body, field);
  if (!container) return { usage: undefined, hasFrameThoughts: false };
  const raw = asRecord(container[field])!;
  const components = copyExact(raw, { ...raw });
  const outer = kind !== "gemini" && body.usage !== raw ? asRecord(body.usage) : undefined;
  const envelope = outer && copyExact(outer, { ...outer });
  for (const [secondsKey, millisecondsKey, bare] of [
    ["audio_seconds", "audio_ms", kind === "openai"],
    ["video_seconds", "video_ms", false],
  ] as const) {
    if (
      attemptUsage(() => measureDuration({}, raw, secondsKey, millisecondsKey, bare, outer)) ===
      undefined
    ) {
      for (const source of [components, envelope]) {
        if (!source) continue;
        delete source[secondsKey];
        delete source[millisecondsKey];
        if (bare) delete source.seconds;
      }
    }
  }
  let geminiTotal: string | undefined;
  if (kind === "openai") {
    for (const source of [components, envelope]) {
      if (!source) continue;
      countReasoningAsOutput(source);
      delete source[TOTAL_FIELDS.openai];
      for (const key of ["input_tokens_details", "prompt_tokens_details"]) {
        const details = asRecord(source[key]);
        if (!details || details.cached_tokens === undefined) continue;
        if (
          attemptUsage(() => readUsageQuantity(details, "cached_tokens", "cached_input_tokens")) ===
          undefined
        ) {
          const cleaned = copyExact(details, { ...details });
          delete cleaned.cached_tokens;
          source[key] = cleaned;
        }
      }
    }
  } else if (kind === "gemini") {
    const read = (key: string) =>
      attemptUsage(() => readUsageQuantity(components, key, "input_tokens"));
    for (const key of [TOTAL_FIELDS.gemini, "promptTokenCount", "toolUsePromptTokenCount"])
      if (read(key) === undefined) delete components[key];
    geminiTotal = read(TOTAL_FIELDS.gemini) ?? geminiTerminal?.total;
    if (geminiTotal !== undefined) components.totalTokenCount = geminiTotal;
    const prompt = read("promptTokenCount") ?? (previous && providerInputs.get(previous)?.prompt);
    const cached = read("cachedContentTokenCount");
    if (cached === undefined || (prompt !== undefined && BigInt(cached) > BigInt(prompt))) {
      delete components.cachedContentTokenCount;
    }
  }
  const hasFrameThoughts =
    kind === "gemini" &&
    attemptUsage(() => readUsageQuantity(components, "thoughtsTokenCount", "reasoning_tokens")) !==
      undefined;
  const priorGeminiReasoning = kind === "gemini" ? previous?.reasoning_tokens : undefined;
  let seed: Usage | undefined;
  if (previous && (kind === "openai" || kind === "gemini")) {
    const { output_tokens: _output, reasoning_tokens: _reasoning, ...prior } = previous;
    seed = retainInputEvidence(previous, prior);
    if (kind === "gemini") {
      if (priorGeminiReasoning !== undefined) seed.reasoning_tokens = priorGeminiReasoning;
      const evidence = providerInputs.get(previous);
      if (
        evidence &&
        (previous.output_tokens === undefined ||
          (!geminiTerminal?.hasOutput && geminiTotal === undefined))
      )
        providerInputs.set(seed, { ...evidence, geminiCandidates: undefined });
    }
  }
  const frame = { ...container, [field]: components };
  const decode = (prior?: Usage, partition = cachePartition) =>
    attemptUsage(() => extractFrameUsage(frame, kind, prior, partition, true, envelope));
  function retry(): Usage | undefined {
    if (kind !== "openai" || !cachePartition?.writes) return seed && decode();
    const aggregateOnly = {
      ...cachePartition,
      writes: { total_fields: cachePartition.writes.total_fields },
    };
    const aggregate = decode(seed, aggregateOnly);
    if (aggregate || !seed || seed.cache_write_tokens !== undefined) return aggregate;
    const inputs = providerInputs.get(seed);
    if (!inputs || inputs.includedWrites === undefined) return;
    clearCacheWriteUsage(seed);
    providerInputs.set(seed, { ...inputs, includedWrites: undefined });
    return decode(seed, aggregateOnly);
  }
  const decoded = decode(seed) ?? retry();
  if (decoded) return { usage: decoded, hasFrameThoughts, geminiTotal };
  const usage = preferReliableUsage(
    envelope && readComponentTotals(envelope, kind),
    readComponentTotals(components, kind, priorGeminiReasoning),
  );
  const read = (key: string) =>
    agree(quantity(components, key), envelope && quantity(envelope, key));
  const tools = extractExtendedToolUsage(frame, components, kind, read, envelope, attemptUsage);
  return {
    usage: Object.keys(tools).length ? { ...usage, ...tools } : usage,
    hasFrameThoughts,
    geminiTotal,
  };
}

export function recoverUsage(
  body: Record<string, unknown>,
  kind: UsageDialect,
  previous?: Usage,
  cachePartition?: UsageCachePartition,
): Usage | undefined {
  const { usage: current } = recoverFrameUsage(body, kind, cachePartition, previous);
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
