import { ModelError, optionalObject } from "../../values/errors.ts";
import type {
  HostedToolDimension,
  Protocol,
  Usage,
  UsageCachePartition,
  UsageDialect,
} from "../../values/vocabulary.ts";
import type { StreamNonTextOutput } from "../ir/stream.ts";
import { createGeminiStreamUsage } from "./gemini-stream.ts";
import { fetchedUrls, hostedItemDimension } from "./hosted-tools.ts";
import {
  providerInputs,
  hasPositivePromptCache,
  retainInputEvidence,
  withoutPromptPartition,
} from "./input.ts";
import { createOpenAIStreamTotals } from "./openai-totals.ts";
import { isUsageConflict, preferReliableUsage, recoverFrameUsage } from "./recover.ts";
import { createHostedToolHistory, recordHostedCall } from "./tool-outputs.ts";
import {
  assertCompleteCacheWriteUsage,
  applyCacheWriteSnapshot,
  completeFinalTokenUsage,
  extractStreamUsage,
  extractFrameUsage,
  mergeStreamCacheWrites,
  openAIStreamUsageTotal,
  usageTotalConflict,
  usageTotalConflicts,
} from "./usage.ts";

const FINAL_USAGE_FRAME = { finalUsageFrame: true } as const;
const FINAL_OUTPUT_FRAME = { finalUsageFrame: true, finalOutputUsageFrame: true } as const;
const INLINE_CHAT_USAGE_FRAME = { inlineChatUsageFrame: true } as const;

type UsageEvent = {
  type?: string;
  terminal: boolean;
  messageStopUsage: boolean;
  ignoreOutputUsage: boolean;
  outputChunks: number;
  reportChatOutputSample: boolean;
  aliasedCacheWrites?: Usage | undefined;
  aliasedUsage?: Usage | undefined;
};

type UsageFrame = {
  replaceInputUsage?: true;
  finalUsageFrame?: true;
  finalOutputUsageFrame?: true;
  inlineChatUsageFrame?: true;
  chatOutputSample?: string;
};

export class StreamUsage {
  usage: Usage | undefined;
  outputUsageFinality: "explicit" | "inline" | undefined;
  private lastReportedOutput: string | undefined;
  private maxOutputFloor: bigint | undefined;
  private inlineChatOutputUsage: string | undefined;
  private readonly geminiUsage: ReturnType<typeof createGeminiStreamUsage> | undefined;
  private openAITotals: ReturnType<typeof createOpenAIStreamTotals> | undefined;
  private completedTools: ReturnType<typeof createHostedToolHistory> | undefined;
  private readonly seenToolIdentities = new Set<string>();
  private readonly startedCalls = new Map<HostedToolDimension, number>();
  private usesAliasedCacheWrites = false;
  private chatCompleted = false;
  private chatText = false;
  private chatUsageReported = false;
  private plainChat = true;
  private confirmedInput = false;
  private usageFailed = false;
  private conflict: ModelError | undefined;

  constructor(
    private readonly source: Protocol,
    private readonly kind: UsageDialect,
    private readonly options: {
      cachePartition?: UsageCachePartition | undefined;
    },
  ) {
    if (kind === "gemini") this.geminiUsage = createGeminiStreamUsage();
  }

  private get reportedTotal(): string | undefined {
    return this.geminiUsage?.total ?? this.openAITotals?.total;
  }

  private currentNormalOutputFloor(): string | undefined {
    return this.geminiUsage
      ? this.geminiUsage.outputTokenFloor(this.lastReportedOutput, this.usage)
      : this.lastReportedOutput;
  }

  private recordOutputFloor(value: string | undefined): void {
    if (value === undefined) return;
    const count = BigInt(value);
    if (this.maxOutputFloor === undefined || count > this.maxOutputFloor) {
      this.maxOutputFloor = count;
    }
  }

  private get observedFloor(): bigint | undefined {
    const pending = this.geminiUsage?.provisionalFloor;
    return pending !== undefined &&
      (this.maxOutputFloor === undefined || pending > this.maxOutputFloor)
      ? pending
      : this.maxOutputFloor;
  }

  get outputTokenFloor(): string | undefined {
    return this.observedFloor?.toString();
  }

  settlementUsage(usage = this.usage): Usage | undefined {
    return this.geminiUsage ? this.geminiUsage.settlementUsage(usage) : usage;
  }

  get settlementEvidence() {
    return {
      usage: this.settlementUsage(),
      finality: this.outputUsageFinality,
      finalInputUsage: this.confirmedInput,
      canOmitChatUsage:
        this.plainChat &&
        this.chatCompleted &&
        this.chatText &&
        (!this.chatUsageReported || this.usage !== undefined),
      outputTokenFloor: this.outputTokenFloor,
      reportedTotal: this.reportedTotal,
    };
  }

  get failed(): boolean {
    return this.usageFailed;
  }

  get usageConflict(): ModelError | undefined {
    return this.conflict;
  }

  reportUsageConflict(error: ModelError): void {
    this.conflict ??= error;
    this.usageFailed = false;
  }

  guardUsage<T>(read: () => T): T | undefined {
    if (this.conflict) return undefined;
    try {
      return read();
    } catch (error) {
      if (!isUsageConflict(error)) throw error;
      this.reportUsageConflict(error);
      return undefined;
    }
  }

  private classifyFrame(
    body: Record<string, unknown>,
    event: { terminal: boolean; messageStopUsage: boolean },
  ): { finalUsageFrame: boolean; inlineChatUsageFrame: boolean } {
    const choices = Array.isArray(body.choices) ? body.choices : undefined;
    const inlineChatUsageFrame = this.chatChoiceFinished && Boolean(choices?.length);
    const finalUsageFrame =
      event.terminal ||
      event.messageStopUsage ||
      (this.chatChoiceFinished && choices?.length === 0);
    return { finalUsageFrame, inlineChatUsageFrame };
  }

  private recover(body: Record<string, unknown>, event: UsageEvent): UsageFrame | undefined {
    const { finalUsageFrame, inlineChatUsageFrame } = this.classifyFrame(body, event);
    const frame = finalUsageFrame
      ? FINAL_USAGE_FRAME
      : inlineChatUsageFrame
        ? INLINE_CHAT_USAGE_FRAME
        : undefined;
    const {
      usage: raw,
      hasFrameThoughts,
      geminiTotal,
    } = recoverFrameUsage(
      body,
      this.kind,
      this.options.cachePartition,
      this.usage,
      finalUsageFrame && this.geminiUsage
        ? { total: this.geminiUsage.total, hasOutput: this.outputUsageFinality !== undefined }
        : undefined,
    );
    this.geminiUsage?.observeRecovery(finalUsageFrame ? geminiTotal : undefined, hasFrameThoughts);
    if (!raw) return frame;
    if (event.ignoreOutputUsage) {
      delete raw.output_tokens;
      delete raw.reasoning_tokens;
    }
    if (raw.output_tokens !== undefined) {
      const confirmed =
        this.geminiUsage?.confirmedFloor(raw, raw.output_tokens) ?? raw.output_tokens;
      const floor = this.observedFloor;
      const regressed = floor !== undefined && BigInt(raw.output_tokens) < floor;
      this.recordOutputFloor(confirmed);
      const invalidFinal =
        regressed ||
        (raw.output_tokens === "0" && event.outputChunks > 0) ||
        Boolean(this.geminiUsage?.thoughtUsagePending);
      if (invalidFinal) {
        this.outputUsageFinality = undefined;
        this.inlineChatOutputUsage = undefined;
        delete raw.output_tokens;
        if (this.usage) delete this.usage.output_tokens;
      } else if (finalUsageFrame) {
        this.outputUsageFinality = "explicit";
        this.inlineChatOutputUsage = undefined;
      } else if (inlineChatUsageFrame && !this.outputUsageFinality) {
        this.inlineChatOutputUsage = raw.output_tokens;
      }
    }
    this.recordOutputFloor(raw.reasoning_tokens);
    if (this.kind !== "anthropic" && raw.input_tokens !== undefined) {
      const priorOutput =
        this.usage?.output_tokens !== undefined &&
        (this.outputUsageFinality !== undefined || this.inlineChatOutputUsage !== undefined)
          ? { output_tokens: this.usage.output_tokens }
          : undefined;
      this.usage = preferReliableUsage(priorOutput, raw);
    } else {
      this.usage = preferReliableUsage(this.usage, raw);
    }
    return frame;
  }

  assertUsageTotal(usage: Usage | undefined): void {
    if (usageTotalConflicts(usage, this.reportedTotal)) {
      this.usageFailed = true;
      throw usageTotalConflict(this.kind);
    }
  }

  completeUsage(usage: Usage | undefined): Usage | undefined {
    assertCompleteCacheWriteUsage(usage, this.kind, this.options.cachePartition);
    if (this.usage && providerInputs.get(this.usage)?.pending12h !== undefined)
      throw usageTotalConflict("openai");
    const completed = completeFinalTokenUsage(
      usage,
      this.reportedTotal,
      this.kind,
      this.openAITotals?.canDeriveCacheHits ?? false,
    );
    this.openAITotals?.validatePartition(usage, completed);
    return completed;
  }

  get chatChoiceFinished(): boolean {
    return this.source === "chat" && this.chatCompleted;
  }

  finishChat(chunks: number, hasExplicitAliasedOutput: boolean): void {
    if (!this.chatChoiceFinished) {
      this.usageFailed = true;
      throw new ModelError(
        502,
        "stream_truncated",
        "Provider did not finish every requested choice",
      );
    }
    if (
      !this.outputUsageFinality &&
      !hasExplicitAliasedOutput &&
      this.inlineChatOutputUsage !== undefined
    ) {
      if (this.conflict) {
        if (
          !(this.inlineChatOutputUsage === "0" && chunks > 0) &&
          (this.maxOutputFloor === undefined ||
            BigInt(this.inlineChatOutputUsage) >= this.maxOutputFloor)
        ) {
          this.outputUsageFinality = "inline";
        }
      } else {
        this.guardUsage(() =>
          this.confirmFinalOutput(this.inlineChatOutputUsage!, chunks, "inline"),
        );
      }
    }
  }

  resetOutput(
    addsThought: boolean,
    chatWasCompleted: boolean,
    nonText?: StreamNonTextOutput,
  ): void {
    if (chatWasCompleted && (this.openAITotals?.total || this.outputUsageFinality === "explicit")) {
      this.reportUsageConflict(
        new ModelError(
          502,
          "usage_alias_conflict",
          "Provider sent output after the final Chat usage",
        ),
      );
    }
    this.outputUsageFinality = undefined;
    this.inlineChatOutputUsage = undefined;
    this.confirmedInput = false;
    if (this.source !== "chat" || chatWasCompleted) this.openAITotals = undefined;
    this.geminiUsage?.resetOutput(addsThought);
    if (!this.usage) return;
    delete this.usage.output_tokens;
    if (this.kind !== "gemini") delete this.usage.reasoning_tokens;
    clearStreamMediaUsage(this.usage, nonText);
  }

  consume(body: Record<string, unknown>, event: UsageEvent): UsageFrame | undefined {
    let frame: UsageFrame | undefined;
    try {
      if (this.source === "responses" && this.kind === "openai")
        body = (this.completedTools ??= createHostedToolHistory())(
          body,
          event.type ?? "",
          event.terminal,
        );
      if (!this.conflict) frame = this.consumeUsage(body, event);
    } catch (error) {
      if (!isUsageConflict(error)) throw error;
      this.reportUsageConflict(error);
    }
    if (this.conflict) frame = this.recover(body, event);
    this.countHostedCalls(body, event.type);
    return frame;
  }

  private consumeUsage(body: Record<string, unknown>, event: UsageEvent): UsageFrame | undefined {
    const hasAliasedOutput = event.aliasedUsage?.output_tokens !== undefined;
    const hasAliasedInput = event.aliasedUsage?.input_tokens !== undefined;
    const hasAliasedCache = event.aliasedUsage?.cached_input_tokens !== undefined;
    const usePreviousTokensForTotal =
      !hasAliasedInput &&
      !hasAliasedOutput &&
      !hasAliasedCache &&
      this.source === "chat" &&
      this.outputUsageFinality === "explicit";
    const { finalUsageFrame, inlineChatUsageFrame } = this.classifyFrame(body, event);
    const hasFinalUsage = finalUsageFrame || inlineChatUsageFrame;
    const partitionedChat =
      this.source === "chat" &&
      this.kind === "openai" &&
      this.options.cachePartition?.miss_field &&
      !this.options.cachePartition.writes;
    if (this.source === "chat" && body.usage !== undefined && body.usage !== null) {
      this.chatUsageReported = true;
    }
    const pairedFrame = partitionedChat && hasFinalUsage;
    const terminal = pairedFrame
      ? extractFrameUsage(body, this.kind, undefined, this.options.cachePartition)
      : undefined;
    let replaceInputUsage = false;
    if (pairedFrame) {
      this.openAITotals ??= createOpenAIStreamTotals();
      replaceInputUsage = this.openAITotals.preparePartition(
        this.usage,
        terminal,
        openAIStreamUsageTotal(body, this.source),
        event.aliasedUsage,
      );
      if (replaceInputUsage) {
        this.confirmedInput = false;
        if (this.usage) this.usage = withoutPromptPartition(this.usage);
      }
    }
    const { payload, usage, envelope } = extractStreamUsage(
      body,
      this.source,
      this.kind,
      this.usage,
      this.options.cachePartition,
      usePreviousTokensForTotal,
    );
    let reported = usage;
    this.usesAliasedCacheWrites ||= event.aliasedCacheWrites !== undefined;
    if (this.usesAliasedCacheWrites) {
      const cacheWrites = mergeStreamCacheWrites(
        payload,
        this.kind,
        event.aliasedCacheWrites,
        this.usage,
        this.options.cachePartition,
        envelope,
      );
      if (cacheWrites) {
        reported ??= this.usage ? retainInputEvidence(this.usage, { ...this.usage }) : {};
        applyCacheWriteSnapshot(reported, cacheWrites);
      }
    }
    if (event.ignoreOutputUsage && reported) {
      delete reported.output_tokens;
      delete reported.reasoning_tokens;
    }
    const fresh = pairedFrame
      ? terminal
      : partitionedChat || hasFinalUsage || event.reportChatOutputSample
        ? extractFrameUsage(
            payload,
            this.kind,
            undefined,
            this.options.cachePartition,
            true,
            envelope,
          )
        : undefined;
    if (partitionedChat && !hasFinalUsage && (fresh || event.aliasedUsage)) {
      this.openAITotals ??= createOpenAIStreamTotals();
      this.openAITotals.observePartitionSample(
        fresh,
        openAIStreamUsageTotal(body, this.source),
        event.aliasedUsage,
      );
    }
    if (
      hasFinalUsage &&
      (fresh?.input_tokens !== undefined || event.aliasedUsage?.input_tokens !== undefined)
    ) {
      this.confirmedInput = true;
    }
    if (hasFinalUsage && this.kind === "openai") {
      const total = openAIStreamUsageTotal(body, this.source);
      const priorCounts = reported ?? this.usage;
      const input =
        fresh?.input_tokens !== undefined
          ? priorCounts?.input_tokens
          : (event.aliasedUsage?.input_tokens ?? priorCounts?.input_tokens);
      const output =
        fresh?.output_tokens ??
        event.aliasedUsage?.output_tokens ??
        (this.outputUsageFinality === "explicit" || this.source !== "chat"
          ? priorCounts?.output_tokens
          : undefined);
      const cached =
        fresh?.cached_input_tokens ??
        event.aliasedUsage?.cached_input_tokens ??
        priorCounts?.cached_input_tokens;
      const counts: Usage = {
        ...priorCounts,
        ...(input === undefined ? {} : { input_tokens: input }),
        ...(output === undefined ? {} : { output_tokens: output }),
        ...(cached === undefined ? {} : { cached_input_tokens: cached }),
      };
      if (priorCounts) retainInputEvidence(priorCounts, counts);
      const reasoning = fresh?.reasoning_tokens ?? event.aliasedUsage?.reasoning_tokens;
      if (reasoning !== undefined) counts.reasoning_tokens = reasoning;
      this.openAITotals ??= createOpenAIStreamTotals();
      try {
        this.openAITotals.observe(
          counts,
          total,
          output !== undefined,
          inlineChatUsageFrame,
          fresh,
          event.aliasedUsage,
        );
      } catch (error) {
        this.usageFailed = true;
        throw error;
      }
      if (
        hasAliasedInput &&
        fresh?.input_tokens === undefined &&
        priorCounts?.input_tokens !== undefined
      ) {
        reported ??= { ...priorCounts };
        delete reported.input_tokens;
      }
    }
    const confirmsOutput = this.observeUsage(
      reported,
      payload,
      hasFinalUsage ? fresh : undefined,
      finalUsageFrame,
      event.outputChunks,
      inlineChatUsageFrame,
    );
    const frame = finalUsageFrame
      ? confirmsOutput
        ? FINAL_OUTPUT_FRAME
        : FINAL_USAGE_FRAME
      : inlineChatUsageFrame
        ? INLINE_CHAT_USAGE_FRAME
        : undefined;
    const chatOutputSample =
      event.reportChatOutputSample && fresh?.output_tokens !== undefined
        ? reported?.output_tokens
        : undefined;
    if (!replaceInputUsage && chatOutputSample === undefined) return frame;
    return {
      ...frame,
      ...(replaceInputUsage && { replaceInputUsage: true }),
      ...(chatOutputSample !== undefined && { chatOutputSample }),
    };
  }

  private countHostedCalls(body: Record<string, unknown>, type: string | undefined): void {
    if (this.kind === "gemini") {
      for (const url of fetchedUrls(body)) this.seenToolIdentities.add(url);
      if (this.seenToolIdentities.size)
        this.startedCalls.set("web_fetch_calls", this.seenToolIdentities.size);
    } else if (this.kind === "anthropic") {
      if (type === "content_block_start") this.countHostedBlock(body.content_block);
      if (type === "message_start") {
        const { content } = optionalObject(body.message);
        if (Array.isArray(content))
          for (const block of content) {
            const { id } = optionalObject(block);
            if (typeof id === "string" && id.trim()) this.countHostedBlock(block);
          }
      }
    }
    if (!this.startedCalls.size) return;
    const counted: Usage = { ...this.usage };
    for (const [dimension, calls] of this.startedCalls) counted[dimension] = String(calls);
    this.usage = this.usage ? retainInputEvidence(this.usage, counted) : counted;
  }

  private countHostedBlock(value: unknown) {
    const { type, id } = optionalObject(value);
    const dimension = hostedItemDimension(type);
    if (dimension) recordHostedCall(this.startedCalls, this.seenToolIdentities, dimension, id);
  }

  observeChatDelta(plain: boolean, hasText: boolean) {
    this.plainChat &&= plain;
    this.chatText ||= hasText;
  }

  observeChatFinish(reason: string): void {
    this.plainChat &&= reason === "stop" || reason === "length";
  }

  completeChat(): void {
    this.chatCompleted = true;
  }

  private observeReportedOutput(output: string | undefined): void {
    if (output === undefined) return;
    const prior = this.lastReportedOutput;
    if (
      prior !== undefined &&
      (output.length < prior.length || (output.length === prior.length && output < prior))
    ) {
      this.usageFailed = true;
      throw new ModelError(
        502,
        "usage_alias_conflict",
        "Provider cumulative output usage regressed",
      );
    }
    this.lastReportedOutput = output;
  }

  private confirmFinalOutput(
    output: string,
    chunks: number,
    finality: "explicit" | "inline",
  ): void {
    if (output === "0" && chunks > 0) {
      this.usageFailed = true;
      throw new ModelError(
        502,
        "usage_alias_conflict",
        "Final zero usage conflicts with streamed output",
      );
    }
    this.outputUsageFinality = finality;
  }

  private observeUsage(
    reported: Usage | undefined,
    payload: Record<string, unknown>,
    fresh: Usage | undefined,
    finalUsageFrame: boolean,
    chunks: number,
    inlineChatFrame: boolean,
  ): boolean {
    let hasFreshOutput = fresh?.output_tokens !== undefined;
    if (this.geminiUsage) {
      const observed = this.geminiUsage.observeFrame({
        payload,
        previous: this.usage,
        reported,
        finalUsageFrame,
        inlineChatFrame,
        observeReportedOutput: (output) => this.observeReportedOutput(output),
      });
      if (observed.conflict) {
        this.usageFailed = true;
        throw observed.conflict;
      }
      if (!reported) return false;
      hasFreshOutput = observed.hasFreshOutput;
    } else {
      if (!reported) return false;
      this.observeReportedOutput(reported.output_tokens);
    }
    if (
      reported.input_tokens === "0" &&
      !hasPositivePromptCache(reported) &&
      fresh?.input_tokens !== "0"
    ) {
      delete reported.input_tokens;
    }
    const freshOutput = hasFreshOutput ? reported.output_tokens : undefined;
    if (freshOutput !== undefined) {
      if (finalUsageFrame) this.confirmFinalOutput(freshOutput, chunks, "explicit");
      else if (inlineChatFrame) this.inlineChatOutputUsage = freshOutput;
    }
    this.usage = reported;
    if (this.geminiUsage) {
      const output = this.currentNormalOutputFloor() ?? reported.output_tokens;
      this.recordOutputFloor(this.geminiUsage.confirmedFloor(reported, output));
    } else this.recordOutputFloor(reported.output_tokens);
    this.recordOutputFloor(reported.reasoning_tokens);
    return finalUsageFrame && freshOutput !== undefined;
  }
}

export function clearStreamMediaUsage(
  usage: Usage,
  nonText: StreamNonTextOutput | undefined,
): void {
  if (nonText?.image) {
    delete usage.image_output_tokens;
    delete usage.images;
  }
  if (nonText?.audio) {
    delete usage.audio_output_tokens;
    delete usage.audio_seconds;
    delete usage.audio_ms;
  }
}
