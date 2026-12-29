import type { OutputAdaptation } from "../protocol/ir/adaptations.ts";
import { type ThinkingDisplay } from "../protocol/ir/request.ts";
import { type StreamNonTextOutput } from "../protocol/ir/stream.ts";
import { parseProviderSseObject, StreamTranslator } from "../protocol/convert/stream.ts";
import { type ToolNames } from "../protocol/ir/request.ts";
import { type ToolBindings } from "../protocol/ir/request.ts";
import {
  hasPositivePromptCache,
  observedOutputUsageFloor,
  retainInputEvidence,
  streamUsageForSettlement,
  withoutOutputUsage,
} from "../protocol/usage/input.ts";
import { clearStreamMediaUsage } from "../protocol/usage/stream.ts";
import { cacheWriteUsage, clearCacheWriteUsage } from "../protocol/usage/usage.ts";
import { isUsageConflict, preferReliableUsage } from "../protocol/usage/recover.ts";
import { isNamedStreamFailure } from "../protocol/wire/finish.ts";
import { copyExact } from "../protocol/wire/json.ts";
import { type SSEEvent } from "../protocol/wire/sse.ts";
import {
  UpstreamStreamError,
  classifyProviderResponseError,
  compileErrorRules,
  compileUsageAliasRules,
  evaluateCompiledErrorRules,
  mergeUsageSources,
  mergeUsageWithCompiledAliases,
  type MatchedProviderError,
} from "./declarative.ts";
import { type MergedProviderOverrides } from "./request-config.ts";
import { ModelError } from "../values/errors.ts";
import { type Protocol, type Usage, type UsageDialect } from "../values/vocabulary.ts";

export type StreamBillingEvidence = {
  finalInputUsage?: boolean;
  canOmitChatUsage?: boolean;
  usage: Usage | undefined;
  finalOutputUsage: boolean;
  requiresReportedOutput?: true;
  outputTokenFloor?: string | undefined;
  reportedTotal?: string | undefined;
};

export type ProviderStreamFrame = ReturnType<StreamTranslator["consume"]>;

export type ProviderStreamOptions = {
  source: Protocol;
  target: Protocol;
  usageDialect: UsageDialect;
  model: string;
  overrides: MergedProviderOverrides;
  upstreamStatus: number;
  eagerInputTools?: ReadonlySet<string> | undefined;
  toolBindings?: ToolBindings | undefined;
  toolNames?: ToolNames | undefined;
  thinkingDisplay?: ThinkingDisplay | undefined;
  includeChatUsage: boolean;
  estimatedInputTokens?: number | undefined;
  candidates?: number | undefined;
  maxAggregateBytes?: number | undefined;
  observeResponse?: (
    body: Record<string, unknown> | undefined,
    event: string,
    error?: MatchedProviderError,
  ) => void;
};

export type ProviderStream = ReturnType<typeof createProviderStream>;

type StreamAliasedUsage = {
  usage: Usage | undefined;
  lastOutput: string | undefined;
  lastChatOutput: string | undefined;
  finalOutputUsage: boolean;
  latestFinalOutput: { source: "native" | "alias" | "both"; count: string } | undefined;
  inlineChatOutputUsage: boolean;
  finalInputUsage: boolean;
};

function mergeStreamUsageAliases(
  previous: StreamAliasedUsage | undefined,
  reported: Usage | undefined,
  frame: {
    replaceInputUsage?: true;
    outputUsageBoundary?: "replace" | "ignore";
    nonTextOutput?: StreamNonTextOutput;
    finalUsageFrame?: true;
    inlineChatUsageFrame?: true;
  },
  nativeFinalOutput: string | undefined,
  nativeHasPromptCache: boolean,
  chatSample?: { nativeOutput: string | undefined },
): StreamAliasedUsage | undefined {
  if (
    !reported &&
    !previous &&
    nativeFinalOutput === undefined &&
    chatSample?.nativeOutput === undefined
  )
    return undefined;
  const priorUsage = previous?.usage;
  if (frame.replaceInputUsage && priorUsage) {
    delete priorUsage.input_tokens;
    delete priorUsage.cached_input_tokens;
  }
  const boundary = frame.outputUsageBoundary;
  if (boundary === "replace" && priorUsage) {
    delete priorUsage.output_tokens;
    delete priorUsage.reasoning_tokens;
    clearStreamMediaUsage(priorUsage, frame.nonTextOutput);
  }
  const output = boundary === "ignore" ? undefined : reported?.output_tokens;
  if (
    reported?.input_tokens === "0" &&
    !nativeHasPromptCache &&
    !hasPositivePromptCache({ ...priorUsage, ...reported }) &&
    !frame.finalUsageFrame &&
    !frame.inlineChatUsageFrame
  )
    delete reported.input_tokens;
  if (
    frame.finalUsageFrame &&
    priorUsage?.input_tokens === "0" &&
    !nativeHasPromptCache &&
    !hasPositivePromptCache({ ...priorUsage, ...reported }) &&
    !previous?.finalInputUsage &&
    reported?.input_tokens === undefined
  )
    delete priorUsage.input_tokens;
  let lastChatOutput = previous?.lastChatOutput;
  if (chatSample) {
    const { nativeOutput } = chatSample;
    if (nativeOutput !== undefined && output !== undefined && nativeOutput !== output)
      throw new ModelError(502, "usage_alias_conflict", "Provider Chat output counts disagree");
    const sample = nativeOutput ?? output;
    if (sample !== undefined) {
      if (lastChatOutput !== undefined && BigInt(sample) < BigInt(lastChatOutput))
        throw new ModelError(
          502,
          "usage_alias_conflict",
          "Provider cumulative Chat output usage regressed",
        );
      lastChatOutput = sample;
    }
  }
  const lastOutput = previous?.lastOutput;
  if (output !== undefined && lastOutput !== undefined && BigInt(output) < BigInt(lastOutput))
    throw new ModelError(
      502,
      "usage_alias_conflict",
      "Provider cumulative alias output usage regressed",
    );
  const aliasFinalOutput = frame.finalUsageFrame ? output : undefined;
  if (
    nativeFinalOutput !== undefined &&
    aliasFinalOutput !== undefined &&
    nativeFinalOutput !== aliasFinalOutput
  ) {
    throw new ModelError(502, "usage_alias_conflict", "Provider final output counts disagree");
  }
  const count = nativeFinalOutput ?? aliasFinalOutput;
  const last = previous?.latestFinalOutput;
  let latestFinalOutput = boundary === undefined ? last : undefined;
  if (count !== undefined) {
    const source =
      nativeFinalOutput === undefined
        ? "alias"
        : aliasFinalOutput === undefined
          ? "native"
          : "both";
    if (
      last &&
      (source !== "native" || last.source !== "native") &&
      BigInt(count) < BigInt(last.count)
    ) {
      throw new ModelError(
        502,
        "usage_alias_conflict",
        "Provider cumulative final output regressed",
      );
    }
    latestFinalOutput = { source, count };
  }
  if (output !== undefined && priorUsage) delete priorUsage.output_tokens;
  const usage = mergeUsageSources(priorUsage, reported);
  if (boundary === "ignore" && usage) {
    delete usage.output_tokens;
    delete usage.reasoning_tokens;
  }
  return {
    usage,
    lastOutput: output ?? lastOutput,
    lastChatOutput,
    latestFinalOutput,
    finalOutputUsage: Boolean(
      (frame.finalUsageFrame && output !== undefined) ||
      (boundary === undefined && previous?.finalOutputUsage),
    ),
    inlineChatOutputUsage: Boolean(
      (frame.inlineChatUsageFrame && output !== undefined) ||
      (boundary === undefined && previous?.inlineChatOutputUsage),
    ),
    finalInputUsage: Boolean(
      (!frame.replaceInputUsage && previous?.finalInputUsage) ||
      (frame.finalUsageFrame && reported?.input_tokens !== undefined),
    ),
  };
}

function preferFinalOutput(
  usage: Usage | undefined,
  finalOutputUsage: boolean,
  otherFinalOutput: string | undefined,
): Usage | undefined {
  if (
    !usage ||
    finalOutputUsage ||
    otherFinalOutput === undefined ||
    usage.output_tokens === undefined
  )
    return streamUsageForSettlement(usage, finalOutputUsage);
  if (BigInt(usage.output_tokens) > BigInt(otherFinalOutput))
    throw new ModelError(502, "usage_alias_conflict", "Final usage is below observed output usage");
  return withoutOutputUsage(usage);
}

function streamOutputEvidence(
  translator: StreamTranslator,
  usage: Usage | undefined,
  finalOutputUsage: boolean,
  outputTokenFloor: string | undefined,
): StreamBillingEvidence {
  const unmeteredNonText = translator.hasUnmeteredNonTextOutput(usage);
  if (
    finalOutputUsage &&
    usage?.output_tokens === "0" &&
    (unmeteredNonText || translator.observedOutput.chunks > 0)
  )
    throw new ModelError(
      502,
      "usage_alias_conflict",
      "Final zero usage conflicts with streamed output",
    );
  return {
    usage,
    finalOutputUsage,
    outputTokenFloor,
    ...(unmeteredNonText && !finalOutputUsage ? { requiresReportedOutput: true } : {}),
  };
}

function readNativeBillingEvidence(
  translator: StreamTranslator,
  aliases: StreamAliasedUsage | undefined,
): StreamBillingEvidence {
  const native = translator.settlementEvidence;
  const nativeFinal =
    native.finality !== undefined && aliases?.latestFinalOutput?.source !== "alias";
  const aliasesFinal = Boolean(
    (aliases?.finalOutputUsage && aliases.latestFinalOutput?.source !== "native") ||
    (translator.source === "chat" &&
      translator.terminal &&
      native.finality !== "explicit" &&
      aliases?.inlineChatOutputUsage),
  );
  const observed = mergeUsageSources(
    preferFinalOutput(
      native.usage,
      nativeFinal,
      aliasesFinal ? aliases?.usage?.output_tokens : undefined,
    ),
    preferFinalOutput(
      aliases?.usage,
      aliasesFinal,
      nativeFinal ? native.usage?.output_tokens : undefined,
    ),
  );
  const reportedFinalOutput = nativeFinal || aliasesFinal;
  const inputForCompletion = streamUsageForSettlement(
    observed,
    reportedFinalOutput,
    translator.protocolComplete,
  );
  const completed = translator.completeFinalUsage(inputForCompletion);
  const usage = completed === inputForCompletion ? observed : completed;
  const finalOutputUsage =
    reportedFinalOutput || completed?.output_tokens !== inputForCompletion?.output_tokens;
  const nativeFloor = native.outputTokenFloor;
  const aliasFloor = aliases?.lastOutput;
  let outputTokenFloor =
    aliasFloor === undefined ||
    (nativeFloor !== undefined && BigInt(nativeFloor) >= BigInt(aliasFloor))
      ? nativeFloor
      : aliasFloor;
  const observedFloor = usage ? observedOutputUsageFloor(usage) : 0n;
  if (observedFloor > BigInt(outputTokenFloor ?? "0")) outputTokenFloor = observedFloor.toString();
  if (
    finalOutputUsage &&
    usage?.output_tokens !== undefined &&
    outputTokenFloor !== undefined &&
    BigInt(usage.output_tokens) < BigInt(outputTokenFloor)
  )
    throw new ModelError(502, "usage_alias_conflict", "Final usage is below observed output usage");
  translator.assertUsageTotal(usage && !finalOutputUsage ? withoutOutputUsage(usage) : usage);
  return {
    ...streamOutputEvidence(translator, usage, finalOutputUsage, outputTokenFloor),
    finalInputUsage: native.finalInputUsage,
    canOmitChatUsage: native.canOmitChatUsage,
    reportedTotal: native.reportedTotal,
  };
}

function maxTokenFloor(...values: (string | bigint | undefined)[]): bigint {
  let best = 0n;
  for (const value of values) {
    if (value === undefined) continue;
    const count = typeof value === "bigint" ? value : BigInt(value);
    if (count > best) best = count;
  }
  return best;
}

type RecoveredAliasedUsage = {
  usage: Usage | undefined;
  maxOutput: bigint | undefined;
  finality: "explicit" | "inline" | undefined;
};

function updateRecoveredAliases(
  previous: RecoveredAliasedUsage | undefined,
  reported: Usage | undefined,
  frame: {
    replaceInputUsage?: true;
    outputUsageBoundary?: "replace" | "ignore";
    nonTextOutput?: StreamNonTextOutput;
    finalUsageFrame?: true;
    inlineChatUsageFrame?: true;
  },
): RecoveredAliasedUsage | undefined {
  if (!previous && !reported) return undefined;
  let usage = previous?.usage ? { ...previous.usage } : undefined;
  let maxOutput = previous?.maxOutput;
  let finality = previous?.finality;
  if (frame.replaceInputUsage && usage) {
    delete usage.input_tokens;
    delete usage.cached_input_tokens;
  }
  if (frame.outputUsageBoundary === "replace") {
    finality = undefined;
    if (usage) {
      delete usage.output_tokens;
      delete usage.reasoning_tokens;
      clearStreamMediaUsage(usage, frame.nonTextOutput);
    }
  }
  if (reported) {
    const incoming: Usage = { ...reported };
    if (frame.outputUsageBoundary === "ignore") {
      delete incoming.output_tokens;
      delete incoming.reasoning_tokens;
    }
    const output = incoming.output_tokens;
    if (output !== undefined) {
      const count = BigInt(output);
      const regressed = maxOutput !== undefined && count < maxOutput;
      if (maxOutput === undefined || count > maxOutput) maxOutput = count;
      if (regressed) {
        finality = undefined;
        delete incoming.output_tokens;
        if (usage) delete usage.output_tokens;
      } else if (frame.finalUsageFrame) {
        finality = "explicit";
      } else if (frame.inlineChatUsageFrame && finality !== "explicit") {
        finality = "inline";
      }
    }
    if (Object.keys(incoming).length > 0) {
      usage = { ...usage, ...incoming };
    }
  }
  return { usage, maxOutput, finality };
}

function readRecoveredBillingEvidence(
  translator: StreamTranslator,
  aliases: StreamAliasedUsage | undefined,
  recoveredAliases: RecoveredAliasedUsage | undefined,
): StreamBillingEvidence {
  const native = translator.settlementEvidence;
  const reliable = preferReliableUsage(recoveredAliases?.usage, native.usage);
  const usage: Usage = reliable ? retainInputEvidence(reliable, { ...reliable }) : {};
  const unmeteredNonText = translator.hasUnmeteredNonTextOutput(usage);
  const floor = maxTokenFloor(
    native.outputTokenFloor,
    aliases?.lastOutput,
    recoveredAliases?.maxOutput,
    observedOutputUsageFloor(usage),
  );
  const nativeOutput = native.finality !== undefined ? native.usage?.output_tokens : undefined;
  const aliasFinal =
    recoveredAliases?.finality === "explicit" ||
    (translator.source === "chat" &&
      translator.protocolComplete &&
      native.finality !== "explicit" &&
      recoveredAliases?.finality === "inline");
  const aliasOutput = aliasFinal ? recoveredAliases?.usage?.output_tokens : undefined;
  const disagree =
    nativeOutput !== undefined && aliasOutput !== undefined && nativeOutput !== aliasOutput;
  const confirmedOutput = disagree ? undefined : (nativeOutput ?? aliasOutput);
  if (
    confirmedOutput !== undefined &&
    BigInt(confirmedOutput) >= floor &&
    !(confirmedOutput === "0" && (unmeteredNonText || translator.observedOutput.chunks > 0))
  ) {
    usage.output_tokens = confirmedOutput;
  } else {
    delete usage.output_tokens;
  }
  const finalOutputUsage = translator.protocolComplete && usage.output_tokens !== undefined;
  return {
    usage,
    finalOutputUsage,
    outputTokenFloor: floor.toString(),
    ...(unmeteredNonText && !finalOutputUsage ? { requiresReportedOutput: true } : {}),
  };
}

export function createProviderStream(options: ProviderStreamOptions) {
  const { overrides, upstreamStatus } = options;
  const translator = new StreamTranslator(
    options.source,
    options.target,
    options.usageDialect,
    options.model,
    {
      cachePartition: overrides.usage_cache_partition,
      reasoningPath: overrides.chatReasoningPath,
      eagerInputTools: options.eagerInputTools,
      toolBindings: options.toolBindings,
      toolNames: options.toolNames,
      thinkingDisplay: options.thinkingDisplay,
      includeChatUsage: options.includeChatUsage,
      estimatedInputTokens: options.estimatedInputTokens,
      candidates: options.candidates,
      ...(options.maxAggregateBytes !== undefined && { maxAggregate: options.maxAggregateBytes }),
    },
  );
  const compiledErrorRules = compileErrorRules(overrides.error_rules);
  const compiledUsageAliases = compileUsageAliasRules(overrides.usage_aliases);
  const hasErrorRules = compiledErrorRules.length > 0;
  const hasUsageAliases = compiledUsageAliases.length > 0;
  let hasTargetOutput = false;
  let aliases: StreamAliasedUsage | undefined;
  let recoveredAliases: RecoveredAliasedUsage | undefined;
  let failedFrame: Record<string, unknown> | undefined;

  function translate(
    event: SSEEvent,
    trackSourceContent: boolean,
    parsedBody: Record<string, unknown> | undefined,
  ): ProviderStreamFrame {
    const observe = options.observeResponse;
    if (!event.data || event.data === "[DONE]") {
      if (observe) {
        observe(
          undefined,
          event.data === "[DONE]" && !isNamedStreamFailure(event.event) ? "[DONE]" : event.event,
        );
      }
      return translator.consume(
        event,
        trackSourceContent,
        parsedBody,
        translator.usageConflict
          ? recoveredAliases?.finality === "explicit"
          : aliases?.finalOutputUsage === true,
      );
    }
    if (
      !hasErrorRules &&
      !hasUsageAliases &&
      !isNamedStreamFailure(event.event) &&
      !event.data.includes('"error"') &&
      !event.data.includes('"response.failed"')
    ) {
      if (observe) {
        if (!translator.terminal || translator.source === "gemini")
          parsedBody ??= parseProviderSseObject(event);
        observe(parsedBody, event.event);
      }
      return translator.consume(
        event,
        trackSourceContent,
        parsedBody,
        translator.usageConflict
          ? recoveredAliases?.finality === "explicit"
          : aliases?.finalOutputUsage === true,
      );
    }
    const providerBody = parsedBody ?? parseProviderSseObject(event);
    if (!providerBody) {
      if (observe) observe(undefined, event.event);
      return translator.consume(event, trackSourceContent);
    }
    const error = translator.answered
      ? undefined
      : ((hasErrorRules
          ? evaluateCompiledErrorRules(upstreamStatus, providerBody, compiledErrorRules)
          : null) ?? classifyProviderResponseError(upstreamStatus, providerBody, event.event));
    if (observe) observe(providerBody, event.event, error ?? undefined);
    if (error) {
      failedFrame = providerBody;
      throw new UpstreamStreamError(error, "Upstream stream error");
    }
    const reportChatOutputSample = translator.source === "chat" && hasUsageAliases;
    let reported: Usage | undefined;
    let aliasConflict: ModelError | undefined;
    if (hasUsageAliases) {
      try {
        reported = mergeUsageWithCompiledAliases(undefined, providerBody, compiledUsageAliases);
      } catch (error) {
        if (!isUsageConflict(error)) throw error;
        aliasConflict = error;
      }
    }
    const aliasedCacheWrites = reported ? cacheWriteUsage(reported) : undefined;
    if (aliasedCacheWrites && reported) clearCacheWriteUsage(reported);
    const frame = translator.consume(
      event,
      trackSourceContent,
      reported !== undefined ? copyExact(providerBody, { ...providerBody }) : providerBody,
      false,
      reportChatOutputSample,
      aliasedCacheWrites,
      reported,
    );
    if (aliasConflict) translator.reportUsageConflict(aliasConflict);
    if (hasUsageAliases) {
      recoveredAliases = updateRecoveredAliases(recoveredAliases, reported, frame);
      translator.guardUsage(() => {
        aliases = mergeStreamUsageAliases(
          aliases,
          reported && Object.keys(reported).length ? reported : undefined,
          frame,
          frame.finalOutputUsageFrame ? translator.usage?.output_tokens : undefined,
          hasPositivePromptCache(translator.usage),
          reportChatOutputSample ? { nativeOutput: frame.chatOutputSample } : undefined,
        );
      });
    }
    return frame;
  }

  function consume(
    event: SSEEvent,
    trackSourceContent: boolean,
    parsedBody?: Record<string, unknown>,
  ): ProviderStreamFrame {
    const frame = translate(event, trackSourceContent, parsedBody);
    if (frame.hasTargetContent) hasTargetOutput = true;
    return frame;
  }

  return {
    observedOutput: translator.observedOutput,
    targetOutput: translator.targetOutput,
    get hasTargetOutput() {
      return (
        hasTargetOutput ||
        (translator.targetOutput !== translator.observedOutput &&
          translator.targetOutput.chunks > 0)
      );
    },
    get hasNonTextOutput(): boolean {
      return translator.hasNonTextOutput;
    },
    get terminal(): boolean {
      return translator.terminal;
    },
    get protocolComplete(): boolean {
      return translator.protocolComplete;
    },
    get holdTerminal(): boolean {
      return translator.holdTerminal;
    },
    get failed(): boolean {
      return translator.failed;
    },
    get failedFrame(): Record<string, unknown> | undefined {
      return failedFrame;
    },
    consume,
    assertComplete(): void {
      translator.assertComplete();
    },
    billingEvidence(): StreamBillingEvidence {
      if (!translator.usageConflict) {
        try {
          return readNativeBillingEvidence(translator, aliases);
        } catch (error) {
          if (!isUsageConflict(error)) throw error;
          translator.reportUsageConflict(error);
        }
      }
      return readRecoveredBillingEvidence(translator, aliases, recoveredAliases);
    },
    get usageConflict(): ModelError | undefined {
      return translator.usageConflict;
    },
    get adaptations(): ReadonlySet<OutputAdaptation> {
      return translator.adaptations;
    },
    finalize(usage: Usage | undefined): Uint8Array[] {
      return translator.finalize(usage);
    },
  };
}
