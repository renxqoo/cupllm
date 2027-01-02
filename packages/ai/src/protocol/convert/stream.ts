import type { Adaptations } from "../ir/adaptations.ts";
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
import { emptyPlaintextStats, type PlaintextStats } from "../usage/plaintext.ts";
import { StreamUsage } from "../usage/stream.ts";
import {
  blockedPrompt,
  hasConversationCompletion,
  isConversationTrailer,
  isNamedStreamFailure,
  reportsError,
  streamFinishMarker,
} from "../wire/finish.ts";
import { copyExact, parseProviderJson } from "../wire/json.ts";
import { type SSEEvent } from "../wire/sse.ts";
import { isPlainObject, ModelError, text } from "../../values/errors.ts";
import {
  type Protocol,
  type Usage,
  type UsageCachePartition,
  type UsageDialect,
} from "../../values/vocabulary.ts";
export type { StreamDelta } from "../ir/stream.ts";

type StreamFrame = {
  chunks: Uint8Array[];
  terminal: boolean;
  splitTerminalText?: true;
  ignored?: true;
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
};

const noopPushDelta = () => {};

export function parseProviderSseObject(event: SSEEvent): Record<string, unknown> | undefined {
  try {
    const value = parseProviderJson(event.data);
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function withoutEmptyError(source: Record<string, unknown>): Record<string, unknown> {
  let body = source;
  if (body.error !== undefined && body.error !== null) {
    const { error: _empty, ...rest } = body;
    body = copyExact(body, rest);
  }
  const response = body.response;
  if (isPlainObject(response) && response.error && !reportsError(response.error))
    body = copyExact(body, {
      ...body,
      response: copyExact(response, { ...response, error: null }),
    });
  return body;
}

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
  readonly observedOutput: PlaintextStats = emptyPlaintextStats();
  private readonly nonTextOutput: StreamNonTextOutput = {};
  private deliveredNonText = false;
  get hasNonTextOutput(): boolean {
    return this.deliveredNonText || Boolean(this.nonTextOutput.image || this.nonTextOutput.audio);
  }
  terminal = false;
  private streamFailed = false;
  private inputEnded = false;
  get failed(): boolean {
    return this.streamFailed || this.metering.failed;
  }

  get ended(): boolean {
    return this.terminal && (this.inputEnded || !this.codec.allowsTrailer);
  }

  get protocolComplete(): boolean {
    return this.terminal && !this.streamFailed;
  }
  holdTerminal = false;
  readonly adaptations: Adaptations = new Set();

  get answered(): boolean {
    return this.terminal || this.holdTerminal || this.lanes.settled;
  }

  private get hasOutput(): boolean {
    return this.observedOutput.chunks > 0 || Object.values(this.nonTextOutput).some(Boolean);
  }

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
      splitTerminalText?: boolean | undefined;
      estimatedInputTokens?: number | undefined;
      candidates?: number | undefined;
      observeResponse?: ((body: Record<string, unknown>) => void) | undefined;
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
    else this.output = new StreamOutput(maxAggregate, this.adaptations, options.toolNames);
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
        adaptations: this.adaptations,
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
  ): StreamFrame {
    if (event.repaired) this.adaptations.add("repaired_event");
    if (isNamedStreamFailure(event.event)) return this.reportFailure();
    if (!event.data || this.ended) return { chunks: [], terminal: this.terminal };
    if (event.data === "[DONE]") {
      const frame = this.endBySentinel(hasExplicitAliasedOutput);
      this.inputEnded = frame.terminal;
      return frame;
    }
    const received = parsedBody ?? parseProviderSseObject(event);
    if (!received) return this.skipEvent();
    const rawType = text(received.type, event.event);
    if (reportsError(received.error) || isNamedStreamFailure(rawType)) return this.reportFailure();
    this.options.observeResponse?.(received);
    const errorless = withoutEmptyError(received);
    const { frames, body, changed } = this.lanes.split(errorless);
    if (changed) this.adaptations.add("candidate_index");
    if (changed || errorless !== received)
      event = { event: event.event, data: event.data, id: event.id, wire: "" };
    const isSingleFrame = frames.length === 1;
    let marksFinish = false;
    let singleMarker: string | undefined;
    let multiMarkers: (string | undefined)[] | undefined;
    if (isSingleFrame) {
      singleMarker = streamFinishMarker(this.source, frames[0]!.body, rawType);
      marksFinish = singleMarker !== undefined;
    } else {
      multiMarkers = [];
      for (let i = 0; i < frames.length; i++) {
        const m = streamFinishMarker(this.source, frames[i]!.body, rawType);
        multiMarkers.push(m);
        if (m !== undefined) marksFinish = true;
      }
    }
    if (this.terminal && isConversationTrailer(this.source, body, this.kind)) {
      const metering = this.metering.consume(body, {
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
    if (isSingleFrame) {
      frames[0]!.lane.finishMarker ??= singleMarker;
    } else {
      for (let i = 0; i < frames.length; i++) {
        frames[i]!.lane.finishMarker ??= multiMarkers![i];
      }
    }
    const finishes =
      this.codec.holdsTerminal &&
      (this.lanes.count === 1
        ? hasConversationCompletion(this.source, body, rawType)
        : marksFinish && this.lanes.complete);
    const splitTerminalText =
      finishes &&
      !this.holdTerminal &&
      !this.terminal &&
      this.options.splitTerminalText === true &&
      isSingleFrame &&
      this.lanes.count === 1;
    this.holdTerminal ||= finishes;
    const providerError = frames[0]!.lane.decoder.providerError?.(rawType, body);
    if (providerError) {
      this.streamFailed = true;
      throw providerError;
    }
    const chatWasCompleted = this.metering.chatChoiceFinished;
    const previousOutputChunks = this.observedOutput.chunks;
    const omitReasoning = this.options.thinkingDisplay === "omitted";
    const collectDeltas = Boolean(this.output || trackSourceContent);
    let pushesTool = false;
    let decoded: DecodedStreamEvent;
    let decodedFrames:
      | {
          lane: (typeof frames)[number]["lane"];
          deltas: StreamDelta[];
          decoded: DecodedStreamEvent;
        }[]
      | undefined;
    if (isSingleFrame && !collectDeltas) {
      const single = frames[0]!;
      const result = single.lane.decoder.decode(
        event,
        single.body,
        rawType,
        trackSourceContent,
        noopPushDelta,
      );
      single.lane.called ||= result.hasChatTool === true || result.hasNamedTool === true;
      decoded = this.lanes.count === 1 ? result : this.mergeDecoded([result], body);
    } else {
      decodedFrames = frames.map(({ lane, body: part }) => {
        const deltas: StreamDelta[] = [];
        const push = collectDeltas
          ? (delta: StreamDelta) => {
              if (
                delta.redacted ||
                delta.image ||
                delta.audio ||
                delta.code ||
                (delta.files && delta.files.length > 0)
              ) {
                this.deliveredNonText = true;
              }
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
              deltas.push(delta);
            }
          : noopPushDelta;
        const result = lane.decoder.decode(event, part, rawType, trackSourceContent, push);
        lane.called ||= result.hasChatTool === true || result.hasNamedTool === true;
        return { lane, deltas, decoded: result };
      });
      decoded =
        decodedFrames.length === 1 && this.lanes.count === 1
          ? decodedFrames[0]!.decoded
          : this.mergeDecoded(
              decodedFrames.map((frame) => frame.decoded),
              body,
            );
    }
    if (this.codec.endsWithSentinel && (this.lanes.complete || this.endsPartialChat(body)))
      this.metering.completeChat();
    this.hasNamedTool ||= decoded.hasNamedTool === true;
    if (this.codec.hasNonTextOutput(rawType, body)) this.deliveredNonText = true;
    const nativePayload = this.native
      ? this.codec.hasNativePayload(rawType, body, this.options.reasoningPath)
      : undefined;
    const nonTextOutput = nativePayload
      ? { ...decoded.nonTextOutput, ...nativePayload }
      : decoded.nonTextOutput;
    const hasNewOutput =
      nonTextOutput !== undefined || this.observedOutput.chunks !== previousOutputChunks;
    if (nonTextOutput) Object.assign(this.nonTextOutput, nonTextOutput);
    const replaceOutputUsage = hasNewOutput || (this.codec.repeatsOutput && decoded.terminal);
    if (replaceOutputUsage)
      this.metering.resetOutput(decoded.addsThought, chatWasCompleted, nonTextOutput);
    const metering = this.metering.consume(body, {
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
    const native = this.native?.relay(
      event,
      body,
      rawType,
      this.metering.usage,
      !this.usageConflict && metering?.finalOutputUsageFrame === true,
      !this.usageConflict && (metering?.inlineChatUsageFrame === true || decoded.terminal),
      splitTerminalText && !frames[0]!.lane.called && !this.hasNonTextOutput && !this.usageConflict,
    );
    if (native?.withheld) return { chunks: [], terminal: decoded.terminal, ...metering };
    let convertedChunks: Uint8Array[] | undefined;
    let convertedText = false;
    if (decodedFrames) {
      for (const { lane, deltas, decoded: part } of decodedFrames) {
        if (!lane.converted || (!lane.seen && part.finish === undefined)) continue;
        const rendered = lane.converted.render(deltas, part, this.metering.usage);
        convertedText ||= rendered.hasText;
        if (convertedChunks) convertedChunks.push(...rendered.chunks);
        else convertedChunks = rendered.chunks;
      }
    }
    this.terminal ||= decoded.terminal;
    return {
      chunks: native?.chunks ?? convertedChunks ?? [],
      ...(native?.splitTerminalText && { splitTerminalText: true }),
      terminal: this.terminal,
      hasSourceText: decoded.hasSourceText,
      hasTargetText: this.output ? convertedText : decoded.hasSourceText,
      hasTargetContent: this.output
        ? this.targetOutput.chunks !== previousTargetChunks
        : decoded.hasSourceText || hasNewOutput,
      ...(hasNewOutput ? { hasNewOutput: true } : {}),
      ...(nonTextOutput && { nonTextOutput }),
      ...(nativePayload !== undefined ||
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
    if (parts.length === 1 && this.lanes.count === 1) return parts[0]!;
    const nonTextOutput = parts.reduce<StreamNonTextOutput | undefined>(
      (merged, part) => (part.nonTextOutput ? { ...merged, ...part.nonTextOutput } : merged),
      undefined,
    );
    if (!this.codec.endsWithSentinel && body.usageMetadata)
      this.lastUsage = { usageMetadata: body.usageMetadata };
    return {
      terminal:
        parts.some((part) => part.terminal && this.lanes.count === 1) ||
        (!this.codec.endsWithSentinel && (this.lanes.complete || blockedPrompt(body))),
      hasSourceText: parts.some((part) => part.hasSourceText),
      hasChatTool: parts.some((part) => part.hasChatTool),
      hasNamedTool: parts.some((part) => part.hasNamedTool),
      addsThought: parts.some((part) => part.addsThought),
      ...(nonTextOutput && { nonTextOutput }),
    };
  }

  reportFailure(): StreamFrame {
    if (this.answered) {
      this.adaptations.add("late_error");
      return { chunks: [], terminal: this.terminal, ignored: true };
    }
    this.streamFailed = true;
    throw new ModelError(502, "provider_stream_error", "Provider reported a stream error");
  }

  private skipEvent(): StreamFrame {
    this.adaptations.add("unreadable_event");
    return { chunks: [], terminal: this.terminal };
  }

  private endBySentinel(hasExplicitAliasedOutput: boolean): StreamFrame {
    if (this.terminal) return { chunks: [], terminal: true };
    const answered = this.answered || this.hasOutput;
    if (this.codec.endsWithSentinel) {
      this.settleChat(answered, hasExplicitAliasedOutput);
      return { chunks: this.native?.sentinel(this.lanes.unfinished()) ?? [], terminal: true };
    }
    if (!answered || (this.native && !this.native.canEnd)) return { chunks: [], terminal: false };
    this.adaptations.add("missing_end");
    this.settle();
    return { chunks: [], terminal: true };
  }

  private settleChat(answered: boolean, hasExplicitAliasedOutput: boolean): void {
    if (answered) this.metering.completeChat();
    if (answered && !this.lanes.settled) this.adaptations.add("missing_end");
    this.metering.finishChat(this.observedOutput.chunks, hasExplicitAliasedOutput);
    this.terminal = true;
  }

  private settle(): void {
    this.terminal = true;
    if (this.lastUsage)
      this.metering.consume(this.lastUsage, {
        terminal: true,
        messageStopUsage: false,
        ignoreOutputUsage: false,
        outputChunks: this.observedOutput.chunks,
        reportChatOutputSample: false,
      });
  }

  assertComplete(): void {
    if (!this.terminal && !this.failed && this.answered) {
      this.adaptations.add("missing_end");
      if (this.codec.endsWithSentinel) this.settleChat(true, false);
      else this.settle();
    }
    if (!this.terminal || this.failed)
      throw new ModelError(
        502,
        this.adaptations.has("unreadable_event") && !this.hasOutput
          ? "invalid_upstream"
          : "stream_truncated",
        "Cannot finalize incomplete stream",
      );
    this.inputEnded = true;
  }

  assertUsageTotal(usage: Usage | undefined): void {
    if (this.terminal && !this.ended) return;
    this.metering.assertUsageTotal(usage);
  }

  completeFinalUsage(usage: Usage | undefined): Usage | undefined {
    return this.protocolComplete ? this.metering.completeUsage(usage) : usage;
  }

  finalize(readUsage: () => Usage | undefined = () => this.usage): Uint8Array[] {
    this.assertComplete();
    if (this.native)
      return this.native.complete(readUsage(), this.finalOutputUsage, this.lanes.unfinished());
    const lanes = this.lanes.delivered();
    const chunks = lanes.flatMap(
      ({ converted, decoder }, position) =>
        converted?.complete(
          readUsage,
          decoder.citations() ?? [],
          this.metering.usage,
          position === lanes.length - 1,
        ) ?? [],
    );
    this.output?.assertAnswered();
    return chunks;
  }
}
