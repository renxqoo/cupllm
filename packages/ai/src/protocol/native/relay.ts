import { text } from "../../values/errors.ts";
import type {
  Protocol,
  Usage,
  UsageCachePartition,
  UsageDialect,
} from "../../values/vocabulary.ts";
import { publicUsage } from "../usage/public.ts";
import { encodeSSE, type SSEEvent } from "../wire/sse.ts";
import { responseSequence } from "../responses/sequence.ts";
import {
  createNativeChatUsageTail,
  encodeSameProtocolEvent,
  splitChatTerminalText,
  type SameProtocolEventOptions,
} from "./stream.ts";

export interface NativeRelayOptions {
  readonly protocol: Protocol;
  readonly dialect: UsageDialect;
  readonly model: string;
  readonly includeChatUsage: boolean;
  readonly cachePartition: UsageCachePartition | undefined;
}

type UnfinishedCandidate = { readonly index: number; readonly called: boolean };

export class NativeRelay {
  private created: number | undefined;
  private sequence = 0;
  private ended = false;
  private identity: string | undefined;
  private readonly openBlocks = new Set<unknown>();
  private readonly usageTail: ReturnType<typeof createNativeChatUsageTail> | undefined;
  private readonly encodeOpts: SameProtocolEventOptions;

  constructor(private readonly options: NativeRelayOptions) {
    const { protocol, dialect, model, includeChatUsage, cachePartition } = options;
    if (protocol === "chat" && includeChatUsage)
      this.usageTail = createNativeChatUsageTail(model, dialect === "openai", cachePartition, () =>
        this.createdAt(),
      );
    this.encodeOpts =
      protocol === "responses"
        ? { assignSequenceNumber: (current) => this.assignSequence(current) }
        : {};
  }

  relay(
    event: SSEEvent,
    body: Record<string, unknown>,
    type: string,
    usage: Usage | undefined,
    finalOutputUsage: boolean,
    carriesUsage: boolean,
    splitTerminalText: boolean,
  ): { chunks: Uint8Array[]; withheld: boolean; splitTerminalText?: true } {
    const { protocol, dialect, model, includeChatUsage } = this.options;
    this.observeEnd(type, body);
    if (protocol === "chat") {
      if (typeof body.created === "number" && Number.isFinite(body.created))
        this.created ??= body.created;
      this.encodeOpts.chatCreated = this.createdAt();
    }
    if (this.usageTail?.observe(event, body, finalOutputUsage))
      return { chunks: [], withheld: true };
    if (splitTerminalText && protocol === "chat") {
      const chunks = splitChatTerminalText(event, body, model);
      if (chunks) return { chunks, withheld: false, splitTerminalText: true };
    }
    const encoded = encodeSameProtocolEvent(
      protocol,
      model,
      includeChatUsage,
      event,
      body,
      dialect === "openai" && carriesUsage ? usage : undefined,
      this.encodeOpts,
    );
    return {
      chunks: encoded ? [encoded] : [],
      withheld: false,
    };
  }

  trailer(event: SSEEvent, body: Record<string, unknown>): Uint8Array[] {
    const { protocol, model } = this.options;
    const encoded = encodeSameProtocolEvent(protocol, model, false, event, body);
    return encoded ? [encoded] : [];
  }

  get canEnd(): boolean {
    return this.options.protocol !== "responses";
  }

  sentinel(unfinished: readonly UnfinishedCandidate[], usage?: Usage): Uint8Array[] {
    if (this.ended) return [];
    this.ended = true;
    const chunks = this.missingEnd(unfinished, usage);
    return this.options.protocol === "chat" && !this.usageTail
      ? [...chunks, encodeSSE("[DONE]")]
      : chunks;
  }

  complete(
    usage: Usage | undefined,
    finalOutputUsage: boolean,
    unfinished: readonly UnfinishedCandidate[],
  ): Uint8Array[] {
    return [
      ...this.sentinel(unfinished, usage),
      ...(this.usageTail?.complete(usage, finalOutputUsage) ?? []),
    ];
  }

  private observeEnd(type: string, body: Record<string, unknown>): void {
    if (this.options.protocol === "chat") this.identity ??= text(body.id) || undefined;
    if (this.options.protocol !== "messages") return;
    if (type === "message_stop") this.ended = true;
    else if (type === "content_block_start") this.openBlocks.add(body.index);
    else if (type === "content_block_stop") this.openBlocks.delete(body.index);
  }

  private missingEnd(
    unfinished: readonly UnfinishedCandidate[],
    usage: Usage | undefined,
  ): Uint8Array[] {
    const { protocol, model } = this.options;
    if (protocol === "chat")
      return unfinished.map(({ index, called }) =>
        encodeSSE({
          ...(this.identity && { id: this.identity }),
          object: "chat.completion.chunk",
          created: this.createdAt(),
          model,
          choices: [{ index, delta: {}, finish_reason: called ? "tool_calls" : "stop" }],
        }),
      );
    if (protocol === "gemini")
      return unfinished.map(({ index }) =>
        encodeSSE({
          candidates: [{ index, content: { role: "model", parts: [] }, finishReason: "STOP" }],
        }),
      );
    if (protocol !== "messages") return [];
    const event = (body: { type: string; [key: string]: unknown }) => encodeSSE(body, body.type);
    return [
      ...[...this.openBlocks].map((index) => event({ type: "content_block_stop", index })),
      ...unfinished.map(({ called }) =>
        event({
          type: "message_delta",
          delta: { stop_reason: called ? "tool_use" : "end_turn", stop_sequence: null },
          usage: publicUsage(usage ?? { output_tokens: "0" }, "messages"),
        }),
      ),
      event({ type: "message_stop" }),
    ];
  }

  private createdAt(): number {
    return (this.created ??= Math.floor(Date.now() / 1000));
  }

  private assignSequence(body: Record<string, unknown>): number {
    const sequence = responseSequence(body, this.sequence);
    this.sequence = sequence + 1;
    return sequence;
  }
}
