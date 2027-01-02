import { type ModelError, optionalObject } from "../../values/errors.ts";
import type { Usage } from "../../values/vocabulary.ts";
import { geminiOutputTokens } from "./evidence.ts";
import { providerInputs, retainInputEvidence } from "./input.ts";
import { readUsageQuantity, usageTotalConflict, usageTotalConflicts } from "./usage.ts";

export type GeminiTerminalCounts = Partial<
  Record<"prompt" | "tool" | "cache" | "candidates" | "thoughts", bigint>
>;

function promptTokenTotal(usage: Usage | undefined): bigint | undefined {
  if (usage?.input_tokens === undefined) return undefined;
  return BigInt(usage.input_tokens) + BigInt(usage.cached_input_tokens ?? "0");
}

function advanceGeminiTerminalCounts(
  previous: GeminiTerminalCounts,
  metadata: Record<string, unknown>,
  candidates: string | undefined,
  fixedTotal: boolean,
  declaredTotal: string | undefined,
): GeminiTerminalCounts | undefined {
  const next = { ...previous };
  const fields = {
    prompt: readUsageQuantity(metadata, "promptTokenCount", "input_tokens"),
    tool: readUsageQuantity(metadata, "toolUsePromptTokenCount", "input_tokens"),
    cache: readUsageQuantity(metadata, "cachedContentTokenCount", "cached_input_tokens"),
    candidates,
    thoughts: readUsageQuantity(metadata, "thoughtsTokenCount", "reasoning_tokens"),
  };
  for (const key of Object.keys(fields) as (keyof GeminiTerminalCounts)[]) {
    const raw = fields[key];
    if (raw === undefined) continue;
    const value = BigInt(raw);
    const prior = previous[key];
    if (prior !== undefined && (fixedTotal ? value !== prior : value < prior)) return;
    next[key] = value;
  }
  if (
    previous.prompt !== undefined &&
    previous.cache !== undefined &&
    next.prompt !== undefined &&
    next.cache !== undefined &&
    next.prompt - next.cache < previous.prompt - previous.cache
  ) {
    return;
  }
  if (declaredTotal !== undefined) {
    const { prompt, tool, cache, candidates: nextCandidates, thoughts } = next;
    const withoutExtraThoughts = (prompt ?? cache ?? 0n) + (tool ?? 0n) + (nextCandidates ?? 0n);
    const sum = withoutExtraThoughts + (thoughts ?? 0n);
    const total = BigInt(declaredTotal);
    const canIncludeThoughts = nextCandidates !== undefined && nextCandidates >= (thoughts ?? 0n);
    const minimum = canIncludeThoughts ? withoutExtraThoughts : sum;
    if (
      minimum > total ||
      (prompt !== undefined &&
        tool !== undefined &&
        nextCandidates !== undefined &&
        thoughts !== undefined &&
        minimum !== total &&
        sum !== total)
    ) {
      return;
    }
  }
  return next;
}

export function createGeminiStreamUsage() {
  let thoughtUsagePending = false;
  let pendingFinalCandidates: string | undefined;
  let terminalCounts: GeminiTerminalCounts = {};
  let pendingTotal: string | undefined;
  let provisional:
    { candidates: bigint; thoughts: bigint; sum: bigint; total: string | undefined } | undefined;

  return {
    get total(): string | undefined {
      return pendingTotal;
    },
    get thoughtUsagePending(): boolean {
      return thoughtUsagePending;
    },
    observeRecovery(total: string | undefined, hasFrameThoughts: boolean): void {
      if (total !== undefined) pendingTotal = total;
      if (hasFrameThoughts) thoughtUsagePending = false;
    },
    get provisionalFloor(): bigint | undefined {
      return provisional?.sum;
    },
    confirmedFloor(usage: Usage, output: string | undefined): string | undefined {
      const inputs = providerInputs.get(usage);
      const count = inputs?.geminiCandidates;
      if (!count || !usage.reasoning_tokens || !output) return output;
      const candidates = BigInt(count);
      const thoughts = BigInt(usage.reasoning_tokens);
      if (!thoughts || candidates < thoughts) return output;
      const total = inputs?.geminiTotal ?? pendingTotal;
      if (output === count && total !== undefined) {
        if (
          provisional &&
          (provisional.total === undefined || provisional.total === total) &&
          candidates >= provisional.candidates &&
          thoughts >= provisional.thoughts
        )
          provisional = undefined;
        return output;
      }
      if (total !== undefined && inputs.prompt !== undefined && inputs.tool !== undefined)
        return output;
      const sum = BigInt(output);
      if (!provisional || sum > provisional.sum || (sum === provisional.sum && total !== undefined))
        provisional = { candidates, thoughts, sum, total };
      return count;
    },
    outputTokenFloor(count: string | undefined, usage: Usage | undefined): string | undefined {
      const reasoning = usage?.reasoning_tokens;
      const input = promptTokenTotal(usage);
      return count !== undefined && reasoning !== undefined
        ? geminiOutputTokens(
            count,
            reasoning,
            input?.toString(),
            pendingTotal ?? (usage && providerInputs.get(usage)?.geminiTotal),
          )
        : count;
    },
    settlementUsage(usage: Usage | undefined): Usage | undefined {
      if (!thoughtUsagePending || usage?.reasoning_tokens === undefined) return usage;
      const { reasoning_tokens: _provisional, ...confirmed } = usage;
      return retainInputEvidence(usage, confirmed);
    },
    resetOutput(addsThought: boolean): void {
      pendingFinalCandidates = undefined;
      pendingTotal = undefined;
      if (addsThought) thoughtUsagePending = true;
    },
    observeFrame(options: {
      payload: Record<string, unknown>;
      previous: Usage | undefined;
      reported: Usage | undefined;
      finalUsageFrame: boolean;
      inlineChatFrame: boolean;
      observeReportedOutput: (output: string | undefined) => void;
    }): { conflict?: ModelError; hasFreshOutput: boolean } {
      const { payload, previous, reported, finalUsageFrame, inlineChatFrame } = options;
      const metadata = optionalObject(payload.usageMetadata);
      const candidateCount = readUsageQuantity(metadata, "candidatesTokenCount", "output_tokens");
      if (finalUsageFrame) {
        const total = readUsageQuantity(metadata, "totalTokenCount", "output_tokens");
        const prior = pendingTotal;
        const previousInput = promptTokenTotal(previous);
        const nextInput = promptTokenTotal(reported);
        const previousVerified =
          prior !== undefined &&
          previousInput !== undefined &&
          previous?.output_tokens !== undefined &&
          !usageTotalConflicts(previous, prior);
        const fixedTotal = prior !== undefined && (total === undefined || total === prior);
        const counts = advanceGeminiTerminalCounts(
          terminalCounts,
          metadata,
          candidateCount,
          fixedTotal,
          total ?? prior,
        );
        if (!counts || (previousVerified && nextInput !== undefined && nextInput < previousInput)) {
          return { conflict: usageTotalConflict("gemini"), hasFreshOutput: false };
        }
        terminalCounts = counts;
        if (reported && counts.candidates !== undefined) {
          reported.output_tokens = geminiOutputTokens(
            counts.candidates.toString(),
            reported.reasoning_tokens,
            nextInput?.toString(),
            total ?? prior,
          );
        }
        if (total !== undefined) {
          if (prior !== undefined && prior !== total) {
            const verifiedAdvance =
              previousVerified &&
              nextInput !== undefined &&
              reported?.output_tokens !== undefined &&
              BigInt(total) > BigInt(prior) &&
              !usageTotalConflicts(reported, total);
            if (!verifiedAdvance) {
              return { conflict: usageTotalConflict("gemini"), hasFreshOutput: false };
            }
          }
          pendingTotal = total;
        }
      }
      if (!reported) return { hasFreshOutput: false };
      const input = promptTokenTotal(reported);
      const total = pendingTotal ?? providerInputs.get(reported)?.geminiTotal;
      const reasoning = reported.reasoning_tokens ?? "0";
      const inferredZero =
        candidateCount === undefined &&
        terminalCounts.candidates === undefined &&
        total !== undefined &&
        input !== undefined &&
        BigInt(total) === input + BigInt(reasoning);
      const candidates = candidateCount ?? (inferredZero ? "0" : undefined);
      if (candidates !== undefined) {
        reported.output_tokens = geminiOutputTokens(
          candidates,
          reasoning,
          input?.toString(),
          total,
        );
      }
      options.observeReportedOutput(candidates);
      let hasFreshOutput = (finalUsageFrame || inlineChatFrame) && candidates !== undefined;
      const thoughtUsage = readUsageQuantity(metadata, "thoughtsTokenCount", "reasoning_tokens");
      if (thoughtUsage !== undefined) {
        thoughtUsagePending = false;
        if (candidates === undefined && pendingFinalCandidates !== undefined) {
          reported.output_tokens = geminiOutputTokens(
            pendingFinalCandidates,
            thoughtUsage,
            input?.toString(),
            total,
          );
          hasFreshOutput = true;
        }
        pendingFinalCandidates = undefined;
      }
      if (thoughtUsagePending) {
        if ((finalUsageFrame || inlineChatFrame) && candidates !== undefined) {
          pendingFinalCandidates = candidates;
        }
        delete reported.output_tokens;
      }
      return { hasFreshOutput };
    },
  };
}
