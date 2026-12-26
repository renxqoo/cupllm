import { type ThinkingDisplay } from "../ir/request.ts";
import { streamCodecs } from "./codecs.ts";
import { CandidateLanes, isUsageOnlyChatFrame } from "./candidate-lanes.ts";
import { ConvertedStream } from "./converted-stream.ts";
import { type ToolNames } from "../ir/request.ts";
import {
  isDetailDelta,
  type DecodedStreamEvent,
  type StreamCodec,
  type StreamDelta,
  type StreamNonTextOutput,
} from "../ir/stream.ts";
import { StreamOutput } from "../shared/stream-output.ts";
import { NativeRelay } from "../native/relay.ts";
import { type ToolBindings } from "../ir/request.ts";
import { hasMediaUsage } from "../usage/modalities.ts";
import { type PlaintextStats } from "../usage/plaintext.ts";
import { StreamUsage } from "../usage/stream.ts";
import {
  blockedPrompt,
  hasConversationCompletion,
  isConversationTrailer,
  isNamedStreamFailure,
  streamFinishMarker,
} from "../wire/finish.ts";
import { parseProviderJson } from "../wire/json.ts";
import { type SSEEvent } from "../wire/sse.ts";
import { ModelError, providerObject as object, text } from "../../values/errors.ts";
import {
  type Protocol,
  type Usage,
  type UsageCachePartition,
  type UsageDialect,
} from "../../values/vocabulary.ts";
export type { StreamDelta } from "../ir/stream.ts";

const noopPushDelta = () => {};

export class StreamTranslator {
  private readonly metering: StreamUsage;
  private readonly lanes: CandidateLanes;
  private hasNamedTool = false;
  private readonly codec: StreamCodec;
  private readonly output: StreamOutput | undefined;
  private lastUsage: Record<string, unknown> | undefined;
  private readonly native: NativeRelay | undefined;
  get usage(): Usage | undefined {
    return this.metering.usage;
  }
  get settlementEvidence() {
    return this.metering.settlementEvidence;
  }
  get finalOutputUsage(): boolean {
    return this.metering.outputUsageFinality !== undefined;
  }
  get targetOutput(): PlaintextStats {
    return this.output?.stats ?? this.observedOutput;
  }
  readonly observedOutput: PlaintextStats = { asciiChars: 0, nonAsciiChars: 0, chunks: 0 };
  private readonly nonTextOutput: StreamNonTextOutput = {};
  terminal = false;
  private streamFailed = false;
  get failed(): boolean {
    return this.streamFailed || this.metering.failed;
  }

  get protocolComplete(): boolean {
    return this.terminal && !this.streamFailed;
  }
  holdTerminal = false;
  constructor(
    readonly source: Protocol,
    readonly target: Protocol,
    private readonly kind: UsageDialect,
    readonly model: string,
    private readonly options: {
      maxAggregate?: number;
      cachePartition?: UsageCachePartition | undefined;
      reasoningPath?: readonly string[] | undefined;
      eagerInputTools?: ReadonlySet<string> | undefined;
      toolBindings?: ToolBindings | undefined;
      toolNames?: ToolNames | undefined;
      thinkingDisplay?: ThinkingDisplay | undefined;
      includeChatUsage?: boolean;
      estimatedInputTokens?: number | undefined;
      candidates?: number | undefined;
    } = {},
  ) {
    const { maxAggregate = 1_048_576, includeChatUsage = false } = options;
    this.codec = streamCodecs[source];
    this.metering = new StreamUsage(source, kind, options);
    if (source === target && !options.toolBindings)
      this.native = new NativeRelay({
        protocol: source,
        dialect: kind,
        model,
        includeChatUsage,
        cachePartition: options.cachePartition,
      });
    else this.output = new StreamOutput(maxAggregate);
    const id = `gen_${crypto.randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    this.lanes = new CandidateLanes(source, options.candidates ?? 1, (candidate) => {
      const converted =
        this.output &&
        new ConvertedStream(source, target, model, {
          id,
          created,
          candidate,
          output: this.output,
          includeChatUsage,
          estimatedInputTokens: options.estimatedInputTokens,
          eagerInputTools: options.eagerInputTools,
          toolBindings: options.toolBindings,
        });
      const decoder = this.codec.createDecoder({
        candidate,
        sink: converted,
        toolNames: options.toolNames,
        observed: this.observedOutput,
        metering: this.metering,
        maxAggregate,
        reasoningPath: options.reasoningPath,
        thinkingDisplay: options.thinkingDisplay,
      });
      return { converted, decoder };
    });
  }

  get usageConflict(): ModelError | undefined {
    return this.metering.usageConflict;
  }

  reportUsageConflict(error: ModelError): void {
    this.metering.reportUsageConflict(error);
  }

  guardUsage(read: () => void): void {
    this.metering.guardUsage(read);
  }

  private meter(...args: Parameters<StreamUsage["consume"]>) {
    const frame = this.metering.guardUsage(() => this.metering.consume(...args));
    if (this.usageConflict) this.metering.recover(args[0]);
    return frame;
  }

  private failProviderStream(): never {
    this.streamFailed = true;
    throw new ModelError(502, "provider_stream_error", "Provider reported a stream error");
  }

  private failTrailingFrame(): never {
    this.streamFailed = true;
    throw new ModelError(
      502,
      "unexpected_trailing_event",
      "Provider sent data after completed output",
    );
  }

  hasUnmeteredNonTextOutput(usage: Usage | undefined): boolean {
    return Boolean(
      this.nonTextOutput.other ||
      (this.nonTextOutput.image && !hasMediaUsage("image", usage)) ||
      (this.nonTextOutput.audio && !hasMediaUsage("audio", usage)),
    );
  }

  consume(
    event: SSEEvent,
    trackSourceContent = false,
    parsedBody?: Record<string, unknown>,
    hasExplicitAliasedOutput = false,
    reportChatOutputSample = false,
    aliasedCacheWrites?: Usage,
    aliasedUsage?: Usage,
  ): {
    chunks: Uint8Array[];
    terminal: boolean;
    hasSourceText?: boolean;
    hasSourceContent?: boolean;
    hasTargetText?: boolean;
    hasTargetContent?: boolean;
    hasNewOutput?: true;
    nonTextOutput?: StreamNonTextOutput;
    replaceInputUsage?: true;
    outputUsageBoundary?: "replace" | "ignore";
    finalUsageFrame?: true;
    finalOutputUsageFrame?: true;
    inlineChatUsageFrame?: true;
    chatOutputSample?: string;
  } {
    if (isNamedStreamFailure(event.event)) this.failProviderStream();
    if (!event.data) return { chunks: [], terminal: this.terminal };
    if (event.data === "[DONE]") {
      if (!this.codec.endsWithSentinel)
        throw new ModelError(502, "invalid_upstream", "Unexpected terminal sentinel");
      if (this.terminal) this.failTrailingFrame();
      if (this.lanes.settled) this.metering.completeChat();
      this.metering.finishChat(this.observedOutput.chunks, hasExplicitAliasedOutput);
      this.terminal = true;
      return {
        chunks: this.native?.sentinel() ?? [],
        terminal: true,
      };
    }
    if (this.terminal && !this.codec.allowsTrailer) this.failTrailingFrame();
    const body = parsedBody ?? object(parseProviderJson(event.data));
    const rawType = text(body.type, event.event);
    const frames = this.lanes.split(body);
    const markers = frames.map((frame) => streamFinishMarker(this.source, frame.body, rawType));
    const marksFinish = markers.some((marker) => marker !== undefined);
    const conflicts = markers.some(
      (marker, index) => marker !== undefined && marker !== frames[index]!.lane.finishMarker,
    );
    if (this.terminal) {
      if (
        isNamedStreamFailure(rawType) ||
        !isConversationTrailer(this.source, body, this.kind) ||
        conflicts
      )
        this.failTrailingFrame();
      const metering = this.meter(body, {
        terminal: true,
        messageStopUsage: false,
        ignoreOutputUsage: false,
        outputChunks: this.observedOutput.chunks,
        reportChatOutputSample,
        aliasedCacheWrites,
        aliasedUsage,
      });
      return {
        chunks: this.native?.trailer(event, body) ?? [],
        terminal: true,
        ...metering,
      };
    }
    if (body.error || isNamedStreamFailure(rawType)) this.failProviderStream();
    const finishedLanes = frames.map(({ lane }) => lane.finishMarker !== undefined);
    if (conflicts)
      for (const [index, { lane }] of frames.entries()) {
        const marker = markers[index];
        if (marker === undefined) continue;
        if (lane.finishMarker !== undefined && lane.finishMarker !== marker) {
          this.failTrailingFrame();
        }
        lane.finishMarker = marker;
      }
    const completedBefore = this.holdTerminal;
    const finishes =
      this.codec.holdsTerminal &&
      (this.lanes.count === 1
        ? hasConversationCompletion(this.source, body, rawType)
        : marksFinish && this.lanes.complete);
    this.holdTerminal ||= finishes;
    const providerError = frames[0]!.lane.decoder.providerError?.(rawType, body);
    if (providerError) {
      this.streamFailed = true;
      throw providerError;
    }
    if (
      completedBefore &&
      !finishes &&
      !isConversationTrailer(this.source, body, this.kind, rawType, true)
    )
      this.failTrailingFrame();
    const chatWasCompleted = this.metering.chatChoiceFinished;
    const previousOutputChunks = this.observedOutput.chunks;
    const omitReasoning = this.options.thinkingDisplay === "omitted";
    const collectDeltas = Boolean(this.output || trackSourceContent);
    let pushesTool = false;
    const decodedFrames = frames.map(({ lane, body: part }, index) => {
      const chunksBefore = this.observedOutput.chunks;
      const deltas: StreamDelta[] = [];
      const push = collectDeltas
        ? (delta: StreamDelta) => {
            const sealed = Boolean(delta.signature || delta.redacted);
            if (delta.type === "reasoning" && omitReasoning && !sealed) return;
            if (
              delta.type !== "tool" &&
              !isDetailDelta(delta) &&
              !sealed &&
              delta.text.length === 0
            )
              return;
            pushesTool ||= delta.type === "tool" && Boolean(delta.text || delta.id || delta.name);
            const name = delta.name && this.options.toolNames?.get(delta.name);
            deltas.push(name ? { ...delta, name } : delta);
          }
        : noopPushDelta;
      const result = lane.decoder.decode(event, part, rawType, trackSourceContent, push);
      if (
        finishedLanes[index] &&
        this.lanes.count > 1 &&
        (result.nonTextOutput || this.observedOutput.chunks !== chunksBefore)
      )
        this.failTrailingFrame();
      return { lane, deltas, decoded: result };
    });
    const decoded = this.mergeDecoded(
      decodedFrames.map((frame) => frame.decoded),
      body,
    );
    if (this.codec.endsWithSentinel && (this.lanes.complete || this.endsPartialChat(body)))
      this.metering.completeChat();
    this.hasNamedTool ||= decoded.hasNamedTool === true;
    const nonTextOutput = decoded.nonTextOutput;
    const hasNewOutput =
      nonTextOutput !== undefined || this.observedOutput.chunks !== previousOutputChunks;
    if (completedBefore && hasNewOutput) this.failTrailingFrame();
    if (nonTextOutput) Object.assign(this.nonTextOutput, nonTextOutput);
    const replaceOutputUsage = hasNewOutput || (this.codec.repeatsOutput && decoded.terminal);
    if (replaceOutputUsage)
      this.metering.resetOutput(decoded.addsThought, chatWasCompleted, nonTextOutput);
    const metering = this.meter(body, {
      type: rawType,
      terminal: decoded.terminal,
      messageStopUsage: decoded.usageDelta === true && this.holdTerminal,
      ignoreOutputUsage: decoded.ignoreOutputUsage === true,
      outputChunks: this.observedOutput.chunks,
      reportChatOutputSample,
      aliasedCacheWrites,
      aliasedUsage,
    });
    const previousTargetChunks = this.targetOutput.chunks;
    const native = this.native?.relay(event, body, rawType, this.metering.usage, {
      finalOutputUsage: metering?.finalOutputUsageFrame === true,
      carriesUsage: metering?.inlineChatUsageFrame === true || decoded.terminal,
    });
    if (native?.withheld) return { chunks: [], terminal: decoded.terminal, ...metering };
    let convertedChunks: Uint8Array[] | undefined;
    let convertedText = false;
    for (const { lane, deltas, decoded: part } of decodedFrames) {
      if (!lane.converted || (!lane.seen && part.finish === undefined)) continue;
      const rendered = lane.converted.render(deltas, part, this.metering.usage);
      convertedText ||= rendered.hasText;
      if (convertedChunks) convertedChunks.push(...rendered.chunks);
      else convertedChunks = rendered.chunks;
    }
    this.terminal = decoded.terminal;
    const nativePayload = native?.hasPayload === true;
    return {
      chunks: native?.chunks ?? convertedChunks ?? [],
      terminal: decoded.terminal,
      hasSourceText: decoded.hasSourceText,
      hasTargetText: this.output ? convertedText : decoded.hasSourceText,
      hasTargetContent: this.output
        ? this.targetOutput.chunks !== previousTargetChunks
        : decoded.hasSourceText ||
          nativePayload ||
          nonTextOutput !== undefined ||
          (hasNewOutput && (decoded.addsThought || this.hasNamedTool)),
      ...(hasNewOutput ? { hasNewOutput: true } : {}),
      ...(nonTextOutput && { nonTextOutput }),
      ...(nativePayload ||
      (trackSourceContent && (decoded.hasSourceText || decoded.hasChatTool || pushesTool))
        ? { hasSourceContent: true }
        : {}),
      ...(replaceOutputUsage ? { outputUsageBoundary: "replace" } : {}),
      ...(decoded.ignoreOutputUsage ? { outputUsageBoundary: "ignore" } : {}),
      ...metering,
    };
  }

  private endsPartialChat(body: Record<string, unknown>): boolean {
    return isUsageOnlyChatFrame(body) && this.lanes.settled;
  }

  private mergeDecoded(
    parts: readonly DecodedStreamEvent[],
    body: Record<string, unknown>,
  ): DecodedStreamEvent {
    if (this.lanes.count === 1) return parts[0]!;
    const nonTextOutput = parts.reduce<StreamNonTextOutput | undefined>(
      (merged, part) => (part.nonTextOutput ? { ...merged, ...part.nonTextOutput } : merged),
      undefined,
    );
    if (!this.codec.endsWithSentinel && body.usageMetadata)
      this.lastUsage = { usageMetadata: body.usageMetadata };
    return {
      terminal: !this.codec.endsWithSentinel && (this.lanes.complete || blockedPrompt(body)),
      hasSourceText: parts.some((part) => part.hasSourceText),
      hasChatTool: parts.some((part) => part.hasChatTool),
      hasNamedTool: parts.some((part) => part.hasNamedTool),
      addsThought: parts.some((part) => part.addsThought),
      ...(nonTextOutput && { nonTextOutput }),
    };
  }

  private settleMissingCandidates(): void {
    if (
      this.terminal ||
      this.failed ||
      this.lanes.count === 1 ||
      this.codec.endsWithSentinel ||
      !this.lanes.settled
    )
      return;
    this.terminal = true;
    if (this.lastUsage)
      this.meter(this.lastUsage, {
        terminal: true,
        messageStopUsage: false,
        ignoreOutputUsage: false,
        outputChunks: this.observedOutput.chunks,
        reportChatOutputSample: false,
      });
  }

  assertComplete(): void {
    this.settleMissingCandidates();
    if (!this.terminal || this.failed)
      throw new ModelError(502, "stream_truncated", "Cannot finalize incomplete stream");
  }

  assertUsageTotal(usage: Usage | undefined): void {
    this.metering.assertUsageTotal(usage);
  }

  completeFinalUsage(usage: Usage | undefined): Usage | undefined {
    return this.protocolComplete ? this.metering.completeUsage(usage) : usage;
  }

  finalize(usage: Usage | undefined = this.usage): Uint8Array[] {
    this.assertComplete();
    if (this.native) return this.native.complete(usage, this.finalOutputUsage);
    const lanes = this.lanes.delivered();
    return lanes.flatMap(
      ({ converted, decoder }, position) =>
        converted?.complete(
          usage,
          decoder.citations() ?? [],
          this.metering.usage,
          position === lanes.length - 1,
        ) ?? [],
    );
  }
}
