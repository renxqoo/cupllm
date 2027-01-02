import { providerInputs } from "./input.ts";
import { hasExactLiterals } from "../wire/json.ts";
import { measureDuration } from "./duration.ts";
import { promptCacheWrites } from "./public.ts";
import { assertSingleTurnUsage, geminiOutputTokens } from "./evidence.ts";
import { agree, formatBoundedUsageSum, partitionQuantity, quantity } from "./quantities.ts";
import type {
  Operation,
  UsageDialect,
  UsageCachePartition,
  Usage,
} from "../../values/vocabulary.ts";
import { ModelError } from "../../values/errors.ts";
import { readModalityUsage } from "./modalities.ts";
import {
  asRecord,
  assertCompleteCacheWriteUsage,
  applyCacheWriteSnapshot,
  openAIDetail,
  readAnthropicCacheWrites,
  readIncludedCacheWrites,
  usageTotalConflict,
} from "./cache.ts";
import {
  completeFinalTokenUsage,
  extractExtendedToolUsage,
  nestedStreamPayload,
  providerUsageTotal,
  responseUsagePayload,
  usageTotalConflicts,
} from "./extract.ts";

export {
  assertCompleteCacheWriteUsage,
  applyCacheWriteSnapshot,
  cacheWriteUsage,
  clearCacheWriteUsage,
  mergeStreamCacheWrites,
  openAIIncludedCacheWritePaths,
  openAILongCacheWritePaths,
  openAIUsageInputDetails,
  readUsageQuantity,
  usageTotalConflict,
  validateUsageObject,
} from "./cache.ts";
export {
  completeFinalTokenUsage,
  openAIStreamUsageTotal,
  providerUsageTotal,
  usageTotalConflicts,
} from "./extract.ts";

export function extractStreamUsage(
  body: Record<string, unknown>,
  operation: Operation,
  kind: UsageDialect,
  previous?: Usage,
  cachePartition?: UsageCachePartition,
  usePreviousTokensForTotal = true,
) {
  const nested = nestedStreamPayload(body, operation);
  if (nested) {
    const payload =
      operation === "responses" && kind === "openai" ? responseUsagePayload(body, nested) : nested;
    const envelope =
      (kind === "openai" || kind === "anthropic") && body.usage !== payload.usage
        ? asRecord(body.usage)
        : undefined;
    const usage = extractFrameUsage(
      payload,
      kind,
      previous,
      cachePartition,
      usePreviousTokensForTotal,
      envelope,
    );
    if (usage) return { payload, usage, envelope };
  }
  return {
    payload: body,
    usage: extractFrameUsage(body, kind, previous, cachePartition, usePreviousTokensForTotal),
  };
}

export function extractFinalUsage(
  body: unknown,
  kind: UsageDialect,
  cachePartition?: UsageCachePartition,
  complete = true,
): Usage | undefined {
  const total = providerUsageTotal(body, kind);
  const reported = extractUsage(body, kind, undefined, cachePartition);
  const usage = complete ? completeFinalTokenUsage(reported, total, kind) : reported;
  assertCompleteCacheWriteUsage(usage, kind, cachePartition);
  if (usageTotalConflicts(usage, total)) throw usageTotalConflict(kind);
  return usage;
}

export function extractUsage(...args: Parameters<typeof extractFrameUsage>): Usage | undefined {
  const usage = extractFrameUsage(...args);
  if (usage && providerInputs.get(usage)?.pending12h !== undefined)
    throw usageTotalConflict("openai");
  if (!usage && (args[1] === "gemini" || args[1] === "anthropic")) {
    const value = asRecord(args[0]);
    if (!value) return;
    const tools = extractExtendedToolUsage(value, {}, args[1], () => undefined);
    if (Object.keys(tools).length) return tools;
  }
  return usage;
}

export function extractFrameUsage(
  body: unknown,
  kind: UsageDialect,
  previous?: Usage,
  cachePartition?: UsageCachePartition,
  usePreviousTokensForTotal = true,
  envelope?: Record<string, unknown>,
): Usage | undefined {
  if (kind === "custom") return undefined;
  const value = asRecord(body);
  if (!value) return undefined;
  const raw =
    asRecord(kind === "gemini" ? value.usageMetadata : value.usage) ??
    (kind === "openai" && Array.isArray(value.output) ? {} : undefined);
  if (!raw) return undefined;
  assertSingleTurnUsage(kind, raw);
  if (envelope) assertSingleTurnUsage(kind, envelope);
  const priorEvidence = previous && providerInputs.get(previous);
  const rawExact = hasExactLiterals(raw);
  const read = (key: string) =>
    agree(quantity(raw, key, rawExact), envelope && quantity(envelope, key));
  const prompt =
    kind === "gemini"
      ? quantity(raw, "promptTokenCount", rawExact)
      : agree(read("input_tokens"), kind === "openai" ? read("prompt_tokens") : undefined);
  const toolUse =
    kind === "gemini" ? quantity(raw, "toolUsePromptTokenCount", rawExact) : undefined;
  const previousGeminiInput = kind === "gemini" ? priorEvidence : undefined;
  const geminiPrompt = prompt ?? previousGeminiInput?.prompt;
  const geminiTool = toolUse ?? previousGeminiInput?.tool;
  const input =
    kind === "gemini" && geminiPrompt !== undefined && geminiTool !== undefined
      ? formatBoundedUsageSum(BigInt(geminiPrompt) + BigInt(geminiTool))
      : geminiPrompt;
  const output =
    kind === "gemini"
      ? quantity(raw, "candidatesTokenCount", rawExact)
      : agree(read("output_tokens"), kind === "openai" ? read("completion_tokens") : undefined);
  const openAITotal = kind === "openai" ? read("total_tokens") : undefined;
  const totalTokens = kind === "gemini" ? quantity(raw, "totalTokenCount", rawExact) : undefined;
  const observedCached =
    kind === "openai"
      ? agree(
          agree(
            openAIDetail(raw, envelope, "prompt_tokens_details", "cached_tokens"),
            openAIDetail(raw, envelope, "input_tokens_details", "cached_tokens"),
          ),
          agree(
            partitionQuantity(raw, cachePartition?.hit_field),
            envelope && partitionQuantity(envelope, cachePartition?.hit_field),
          ),
        )
      : kind === "gemini"
        ? quantity(raw, "cachedContentTokenCount", rawExact)
        : read("cache_read_input_tokens");
  const cacheMiss =
    kind === "openai"
      ? agree(
          partitionQuantity(raw, cachePartition?.miss_field),
          envelope && partitionQuantity(envelope, cachePartition?.miss_field),
        )
      : undefined;
  const priorPartition = kind === "openai" ? priorEvidence : undefined;
  const cacheWrites =
    kind === "anthropic"
      ? readAnthropicCacheWrites(raw, envelope)
      : kind === "openai"
        ? readIncludedCacheWrites(raw, cachePartition?.writes, previous, envelope)
        : undefined;
  const includedWrites =
    kind === "openai"
      ? ((cacheWrites && promptCacheWrites(cacheWrites)?.toString()) ??
        priorPartition?.includedWrites)
      : undefined;
  const observedReasoning =
    kind === "gemini"
      ? quantity(raw, "thoughtsTokenCount", rawExact)
      : kind === "openai"
        ? agree(
            openAIDetail(raw, envelope, "completion_tokens_details", "reasoning_tokens"),
            openAIDetail(raw, envelope, "output_tokens_details", "reasoning_tokens"),
          )
        : undefined;
  const usage: Usage = previous ? { ...previous } : {};
  const audioDuration = measureDuration(
    usage,
    raw,
    "audio_seconds",
    "audio_ms",
    kind === "openai",
    envelope,
  );
  const videoDuration = measureDuration(usage, raw, "video_seconds", "video_ms", false, envelope);
  const extended = extractExtendedToolUsage(value, raw, kind, read, envelope);
  const media = readModalityUsage(raw, kind, prompt, output, priorEvidence?.nativeMedia, envelope);
  const hasExtendedUsage =
    Object.keys(extended).length > 0 ||
    media.geminiBreakdown ||
    Object.keys(media.usage).length > 0;
  const totalInput =
    input ??
    (previous?.input_tokens !== undefined && kind !== "anthropic"
      ? (priorPartition?.prompt ??
        formatBoundedUsageSum(
          BigInt(previous.input_tokens) + BigInt(previous.cached_input_tokens ?? "0"),
        ))
      : undefined);
  const observedMiss = cacheMiss ?? priorPartition?.miss;
  if (
    observedMiss !== undefined &&
    includedWrites !== undefined &&
    BigInt(observedMiss) < BigInt(includedWrites)
  )
    throw usageTotalConflict(kind);
  const partitionHit =
    observedCached ?? (priorPartition ? priorPartition.hit : previous?.cached_input_tokens);
  const partitionSum =
    observedMiss !== undefined && partitionHit !== undefined
      ? formatBoundedUsageSum(BigInt(observedMiss) + BigInt(partitionHit))
      : undefined;
  const openAIInput = input ?? partitionSum ?? (usePreviousTokensForTotal ? totalInput : undefined);
  const openAIOutput = output ?? (usePreviousTokensForTotal ? previous?.output_tokens : undefined);
  if (
    openAITotal !== undefined &&
    openAIInput !== undefined &&
    openAIOutput !== undefined &&
    BigInt(openAIInput) + BigInt(openAIOutput) !== BigInt(openAITotal)
  )
    throw usageTotalConflict(kind);
  if (
    input === undefined &&
    toolUse === undefined &&
    output === undefined &&
    !audioDuration &&
    !videoDuration &&
    !hasExtendedUsage &&
    observedCached === undefined &&
    cacheMiss === undefined &&
    cacheWrites === undefined &&
    observedReasoning === undefined
  )
    return undefined;
  let cached = observedCached ?? previous?.cached_input_tokens;
  if (
    kind === "gemini" &&
    geminiPrompt !== undefined &&
    cached !== undefined &&
    BigInt(cached) > BigInt(geminiPrompt)
  )
    throw new ModelError(
      502,
      "invalid_upstream_usage",
      "Provider cached usage exceeds Gemini prompt input",
    );
  const reasoning = observedReasoning ?? previous?.reasoning_tokens;
  const partitionPrompt =
    prompt ?? (previous?.input_tokens !== undefined ? priorPartition?.prompt : undefined);
  if (observedMiss !== undefined && partitionPrompt !== undefined) {
    const difference = BigInt(partitionPrompt) - BigInt(observedMiss);
    if (difference < 0n || (partitionHit !== undefined && difference !== BigInt(partitionHit)))
      throw new ModelError(
        502,
        "usage_alias_conflict",
        "Provider cache partition does not equal prompt usage",
      );
    cached = difference.toString();
  }
  const derivedZeroOutput =
    kind === "gemini" &&
    output === undefined &&
    previousGeminiInput?.geminiCandidates === undefined &&
    totalTokens !== undefined &&
    input !== undefined &&
    BigInt(totalTokens) === BigInt(input) + BigInt(reasoning ?? "0");
  const candidateOutput =
    output ?? (derivedZeroOutput ? "0" : previousGeminiInput?.geminiCandidates);
  if (observedMiss !== undefined && cached !== undefined) {
    usage.input_tokens = observedMiss;
  } else if (totalInput !== undefined) {
    if (kind === "anthropic" || cached === undefined || cached === "0") {
      usage.input_tokens = totalInput;
    } else {
      const uncached = BigInt(totalInput) - BigInt(cached);
      if (uncached < 0n)
        throw new ModelError(
          502,
          "invalid_upstream_usage",
          "Provider cached usage exceeds total input",
        );
      usage.input_tokens = uncached.toString();
    }
  }
  if (includedWrites !== undefined && usage.input_tokens !== undefined) {
    const remaining = BigInt(usage.input_tokens) - BigInt(includedWrites);
    if (remaining < 0n) throw usageTotalConflict(kind);
    usage.input_tokens = remaining.toString();
  }
  if (candidateOutput !== undefined) {
    usage.output_tokens =
      kind === "gemini"
        ? geminiOutputTokens(candidateOutput, reasoning, input, totalTokens)
        : candidateOutput;
  }
  if (
    kind !== "gemini" &&
    reasoning !== undefined &&
    usage.output_tokens !== undefined &&
    BigInt(reasoning) > BigInt(usage.output_tokens)
  )
    throw new ModelError(502, "invalid_upstream_usage", "Reasoning usage exceeds total output");
  if (cached !== undefined) usage.cached_input_tokens = cached;
  const pending12h =
    cacheWrites === undefined
      ? priorPartition?.pending12h
      : cacheWrites.cache_write_tokens === undefined
        ? cacheWrites.cache_write_12h_tokens
        : undefined;
  if (cacheWrites && pending12h === undefined) applyCacheWriteSnapshot(usage, cacheWrites);
  if (reasoning !== undefined) usage.reasoning_tokens = reasoning;
  Object.assign(usage, extended, media.usage);
  if (kind === "gemini") {
    providerInputs.set(usage, {
      prompt: geminiPrompt,
      tool: geminiTool,
      nativeMedia: media.native,
      gemini: true,
      geminiCandidates: candidateOutput,
      geminiTotal: totalTokens,
    });
  } else if (kind === "openai") {
    providerInputs.set(usage, {
      prompt: partitionPrompt,
      miss: observedMiss,
      hit: partitionHit,
      includedWrites,
      pending12h,
      nativeMedia: media.native,
    });
  }
  if (media.native && usageTotalConflicts(usage, undefined)) throw usageTotalConflict(kind);
  return usage;
}
