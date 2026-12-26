import type { Usage } from "../../values/vocabulary.ts";
import type { StreamDelta, StreamTool, StreamWriter, StreamWriterContext } from "../ir/stream.ts";
import type { UrlCitation } from "../shared/citations.ts";
import { OrderedStream } from "../shared/ordered-stream.ts";
import { parseCallArguments } from "../shared/output-parts.ts";
import type { StreamBlock } from "../shared/stream-blocks.ts";
import { publicUsage } from "../usage/public.ts";
import { encodeSSE } from "../wire/sse.ts";
import { messagesCodeBlocks, messagesFileBlocks } from "./code-execution.ts";
import { messagesStopReason } from "./finish.ts";
import { unsupportedMedia } from "./response.ts";
import { messagesSearchCall, messagesSearchResult } from "./search.ts";

function event(type: string, body: Record<string, unknown> = {}): Uint8Array {
  return encodeSSE({ type, ...body }, type);
}

function argumentsDelta(index: number, args: string): Uint8Array {
  return event("content_block_delta", {
    index,
    delta: { type: "input_json_delta", partial_json: args },
  });
}

function toolStart(index: number, { id, name }: StreamTool): Uint8Array {
  return event("content_block_start", {
    index,
    content_block: { type: "tool_use", id, name, input: {} },
  });
}

function completeBlock(index: number, block: Record<string, unknown>): Uint8Array[] {
  const { input } = block;
  return [
    event("content_block_start", {
      index,
      content_block: input === undefined ? block : { ...block, input: {} },
    }),
    ...(input === undefined ? [] : [argumentsDelta(index, JSON.stringify(input))]),
    event("content_block_stop", { index }),
  ];
}

function initialUsage(usage: Usage | undefined, estimate: number | undefined): Usage {
  if (usage?.input_tokens !== undefined) return usage;
  return {
    ...usage,
    input_tokens: estimate !== undefined && estimate > 0 ? String(estimate) : "0",
    output_tokens: usage?.output_tokens ?? "0",
  };
}

export function createMessagesStreamWriter(ctx: StreamWriterContext): StreamWriter {
  const { id, model, output, eagerInputTools } = ctx;
  const searches: { id: string; query: string }[] = [];
  let openIndex: number | undefined;
  let refused = false;
  const close = () => {
    const index = openIndex;
    openIndex = undefined;
    return index === undefined ? [] : [event("content_block_stop", { index })];
  };
  const content = (delta: StreamDelta, { index }: StreamBlock): Uint8Array[] => {
    if (delta.type === "search") {
      const call = messagesSearchCall(delta.id ?? String(index), delta.query ?? "");
      return [...close(), ...completeBlock(index, call)];
    }
    if (delta.image || delta.audio) throw unsupportedMedia();
    if (delta.files) {
      const [call, result] = messagesFileBlocks(delta.files);
      return [
        ...close(),
        ...completeBlock(index, call),
        ...completeBlock(ordered.blocks.reserve(), result),
      ];
    }
    if (delta.code) {
      const [call, result] = messagesCodeBlocks(delta.code);
      return [
        ...close(),
        ...completeBlock(index, call!),
        ...(result ? completeBlock(ordered.blocks.reserve(), result) : []),
      ];
    }
    const isText = delta.type === "text";
    if (isText) output.text(delta.text);
    else output.reasoning(delta.text);
    const frame = event("content_block_delta", {
      index,
      delta: isText
        ? { type: "text_delta", text: delta.text }
        : { type: "thinking_delta", thinking: delta.text },
    });
    if (openIndex === index) return [frame];
    const chunks = close();
    openIndex = index;
    return [
      ...chunks,
      event("content_block_start", {
        index,
        content_block: isText ? { type: "text", text: "" } : { type: "thinking", thinking: "" },
      }),
      frame,
    ];
  };
  const tool = (index: number, call: StreamTool, truncated: boolean) => {
    if (!truncated) parseCallArguments(call.args);
    const args = call.args.trim() || truncated ? call.args : "{}";
    return [
      ...close(),
      toolStart(index, call),
      ...(args ? [argumentsDelta(index, args)] : []),
      event("content_block_stop", { index }),
    ];
  };
  const live = eagerInputTools?.size
    ? {
        names: eagerInputTools,
        open(index: number, call: StreamTool) {
          const chunks = close();
          openIndex = index;
          return [...chunks, toolStart(index, call)];
        },
        append: (index: number, args: string) => [argumentsDelta(index, args)],
        close,
      }
    : undefined;
  const ordered = new OrderedStream(ctx, { content, tool }, true, live);
  const searchResults = (citations: readonly UrlCitation[]) => {
    const chunks: Uint8Array[] = [];
    if (!searches.length && citations.length) {
      searches.push({ id, query: "" });
      chunks.push(...completeBlock(ordered.blocks.reserve(), messagesSearchCall(id, "")));
    }
    for (const [position, search] of searches.entries())
      chunks.push(
        ...completeBlock(
          ordered.blocks.reserve(),
          messagesSearchResult(
            messagesSearchCall(search.id, search.query).id,
            position === searches.length - 1 ? citations : [],
          ),
        ),
      );
    return chunks;
  };
  return {
    start: (usage) => [
      event("message_start", {
        message: {
          id,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: publicUsage(initialUsage(usage, ctx.estimatedInputTokens), "messages"),
        },
      }),
    ],
    tool: (index) => ordered.blocks.tool(index),
    truncateTool: (index) => ordered.truncateTool(index),
    closeTool: (closed) => ordered.closeTool(closed),
    write(delta) {
      if (delta.type === "search")
        searches.push({ id: delta.id ?? String(delta.index), query: delta.query ?? "" });
      if (delta.type !== "refusal") return ordered.write(delta);
      refused = true;
      return ordered.write({ ...delta, type: "text" });
    },
    complete(reason, usage, citations) {
      const finish = refused ? "content_filter" : reason;
      return [
        ...ordered.finish(finish),
        ...close(),
        ...searchResults(citations),
        event("message_delta", {
          delta: { stop_reason: messagesStopReason(finish), stop_sequence: null },
          usage: publicUsage(usage ?? { input_tokens: "0", output_tokens: "0" }, "messages"),
        }),
        event("message_stop"),
      ];
    },
  };
}
