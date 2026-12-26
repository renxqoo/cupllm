import { optionalObject, text } from "../../values/errors.ts";
import type {
  Protocol,
  Usage,
  UsageCachePartition,
  UsageDialect,
} from "../../values/vocabulary.ts";
import { encodeSSE, type SSEEvent } from "../wire/sse.ts";
import { createNativeChatUsageTail, encodeSameProtocolEvent } from "./stream.ts";

export interface NativeRelayOptions {
  readonly protocol: Protocol;
  readonly dialect: UsageDialect;
  readonly model: string;
  readonly includeChatUsage: boolean;
  readonly cachePartition: UsageCachePartition | undefined;
}

function hasNativePayload(
  protocol: Protocol,
  type: string,
  body: Record<string, unknown>,
): boolean {
  if (protocol === "chat")
    return (
      Array.isArray(body.choices) &&
      body.choices.some((choice) => {
        const delta = optionalObject(optionalObject(choice).delta);
        return Boolean(text(optionalObject(delta.audio).transcript));
      })
    );
  if (protocol !== "responses") return false;
  if (type === "response.code_interpreter_call_code.delta") return Boolean(text(body.delta));
  if (type === "response.code_interpreter_call_code.done") return Boolean(text(body.code));
  if (type !== "response.output_item.done") return false;
  const item = optionalObject(body.item);
  return item.type === "code_interpreter_call" && Boolean(text(item.code));
}

export class NativeRelay {
  private created: number | undefined;
  private sequence = 0;
  private readonly usageTail: ReturnType<typeof createNativeChatUsageTail> | undefined;

  constructor(private readonly options: NativeRelayOptions) {
    const { protocol, dialect, model, includeChatUsage, cachePartition } = options;
    if (protocol === "chat" && includeChatUsage)
      this.usageTail = createNativeChatUsageTail(model, dialect === "openai", cachePartition, () =>
        this.createdAt(),
      );
  }

  relay(
    event: SSEEvent,
    body: Record<string, unknown>,
    type: string,
    usage: Usage | undefined,
    frame: { finalOutputUsage: boolean; carriesUsage: boolean },
  ): { chunks: Uint8Array[]; hasPayload: boolean; withheld: boolean } {
    const { protocol, dialect, model, includeChatUsage } = this.options;
    if (protocol === "chat") {
      if (typeof body.created === "number" && Number.isFinite(body.created))
        this.created ??= body.created;
      this.createdAt();
    }
    if (this.usageTail?.observe(event, body, frame.finalOutputUsage))
      return { chunks: [], hasPayload: false, withheld: true };
    const encoded = encodeSameProtocolEvent(
      protocol,
      model,
      includeChatUsage,
      event,
      body,
      dialect === "openai" && frame.carriesUsage ? usage : undefined,
      {
        chatCreated: this.created,
        assignSequenceNumber:
          protocol === "responses" ? (current) => this.assignSequence(current) : undefined,
      },
    );
    return {
      chunks: encoded ? [encoded] : [],
      hasPayload: hasNativePayload(protocol, type, body),
      withheld: false,
    };
  }

  trailer(event: SSEEvent, body: Record<string, unknown>): Uint8Array[] {
    const { protocol, model } = this.options;
    const encoded = encodeSameProtocolEvent(protocol, model, false, event, body);
    return encoded ? [encoded] : [];
  }

  sentinel(): Uint8Array[] {
    return this.usageTail ? [] : [encodeSSE("[DONE]")];
  }

  complete(usage: Usage | undefined, finalOutputUsage: boolean): Uint8Array[] {
    return this.usageTail?.complete(usage, finalOutputUsage) ?? [];
  }

  private createdAt(): number {
    return (this.created ??= Math.floor(Date.now() / 1000));
  }

  private assignSequence(current: unknown): number | undefined {
    if (typeof current === "number" && Number.isSafeInteger(current) && current >= this.sequence) {
      this.sequence = current + 1;
      return undefined;
    }
    return this.sequence++;
  }
}
