import { ModelError } from "../../values/errors.ts";
import { isIncomplete, type Finish } from "../ir/finish.ts";
import { newCallId } from "../ir/response.ts";
import {
  isDetailDelta,
  type StreamDelta,
  type StreamTool,
  type StreamWriterContext,
} from "../ir/stream.ts";
import { hasParsableArguments } from "./output-parts.ts";
import { StreamBlocks, type StreamBlock, type ToolBlock } from "./stream-blocks.ts";

type Entry =
  | { delta: StreamDelta; block: StreamBlock; bytes: number; tool?: undefined }
  | { delta?: undefined; block: ToolBlock; bytes: number; tool: StreamTool };

export interface OrderedEncoder {
  content(delta: StreamDelta, block: StreamBlock): Uint8Array[];
  tool(index: number, tool: StreamTool, truncated: boolean): Uint8Array[];
}

export interface LiveToolEncoder {
  readonly names: ReadonlySet<string>;
  open(index: number, tool: StreamTool): Uint8Array[];
  append(index: number, args: string): Uint8Array[];
  close(): Uint8Array[];
}

export class OrderedStream {
  readonly blocks: StreamBlocks;
  private queue: Entry[] = [];
  private readonly pending = new Map<StreamBlock, "streaming" | "truncated">();
  private open: { block: ToolBlock; id: string } | undefined;
  private bufferedBytes = 0;

  constructor(
    private readonly ctx: StreamWriterContext,
    private readonly encoder: OrderedEncoder,
    positional: boolean,
    private readonly live?: LiveToolEncoder,
  ) {
    this.blocks = new StreamBlocks(ctx, { positional });
  }

  write(delta: StreamDelta): Uint8Array[] {
    if (delta.type === "tool") return this.writeTool(delta);
    const seal = delta.signature ?? delta.redacted;
    if (seal) this.ctx.output.retain(Buffer.byteLength(seal));
    const { block } = this.blocks.openContent(delta);
    if (!this.pending.size) return this.encoder.content(delta, block);
    this.enqueue(delta, block, Boolean(seal));
    return [];
  }

  private writeTool(delta: StreamDelta): Uint8Array[] {
    const { block, first } = this.blocks.openTool(delta);
    const { open } = this;
    if (!first && open?.block === block) {
      if (delta.name || (delta.id && delta.id !== open.id))
        throw new ModelError(502, "conversion_loss", "Tool identity changed after streaming began");
      if (!delta.text) return [];
      this.ctx.output.reasoning(delta.text);
      return this.live!.append(block.index, delta.text);
    }
    if (first) {
      if (this.ctx.delivery === "whole" && !this.pending.size) return this.encodeTool(block, false);
      if (this.ctx.delivery !== "whole") this.pending.set(block, "streaming");
      this.queue.push({ block, tool: block.tool, bytes: 32 });
      this.buffer(32);
    }
    return this.live && this.queue[0]?.block === block ? this.flush() : [];
  }

  private enqueue(delta: StreamDelta, block: StreamBlock, sealed: boolean): void {
    const previous = this.queue.at(-1);
    const merges =
      !sealed &&
      !isDetailDelta(delta) &&
      previous?.delta !== undefined &&
      previous.block === block &&
      !previous.delta.signature &&
      !previous.delta.redacted;
    const media = delta.audio?.data.length ?? delta.image?.data.length ?? 0;
    const scores = (delta.logprobs?.length ?? 0) * 16;
    const bytes = Buffer.byteLength(delta.text) + media + scores + (merges ? 0 : 32);
    if (merges) {
      previous.delta.text += delta.text;
      if (delta.logprobs) (previous.delta.logprobs ??= []).push(...delta.logprobs);
      previous.bytes += bytes;
    } else
      this.queue.push({
        delta: { ...delta, ...(delta.logprobs && { logprobs: [...delta.logprobs] }) },
        block,
        bytes,
      });
    this.buffer(bytes);
  }

  private buffer(bytes: number): void {
    this.bufferedBytes += bytes;
    this.ctx.output.assertBuffered(this.bufferedBytes);
  }

  private encodeTool(block: ToolBlock, truncated: boolean): Uint8Array[] {
    const chunks = this.encoder.tool(block.index, block.tool, truncated);
    if (chunks.length) this.ctx.output.tool(block.tool);
    return chunks;
  }

  truncateTool(sourceIndex: number): void {
    const block = this.blocks.toolBlock(sourceIndex);
    if (block && this.pending.has(block)) this.pending.set(block, "truncated");
  }

  closeTool(sourceIndex: number): Uint8Array[] {
    const block = this.blocks.toolBlock(sourceIndex);
    if (!block || this.pending.get(block) !== "streaming") return [];
    const { name, args } = block.tool;
    if (!this.live?.names.has(name) && !hasParsableArguments(args)) return [];
    this.pending.delete(block);
    return this.flush();
  }

  finish(finish: Finish): Uint8Array[] {
    for (const { tool } of this.queue) if (tool) tool.id ||= newCallId();
    const chunks = this.flush(finish);
    this.pending.clear();
    return chunks;
  }

  private streamLive(live: LiveToolEncoder, block: ToolBlock, ends: boolean, chunks: Uint8Array[]) {
    const { index, tool } = block;
    if (this.open?.block !== block) {
      if (this.ctx.delivery === "interleaved" && !ends && (!tool.id || !tool.args)) return false;
      chunks.push(...live.open(index, tool));
      this.ctx.output.tool(tool);
      if (tool.args) chunks.push(...live.append(index, tool.args));
      this.open = { block, id: tool.id };
    }
    if (this.pending.has(block) && !ends) return false;
    chunks.push(...live.close());
    this.open = undefined;
    return true;
  }

  private flush(finish?: Finish): Uint8Array[] {
    const chunks: Uint8Array[] = [];
    let written = 0;
    for (const { delta, block, bytes, tool } of this.queue) {
      const ends = finish !== undefined;
      if (!tool) chunks.push(...this.encoder.content(delta, block));
      else if (this.live?.names.has(tool.name)) {
        if (!this.streamLive(this.live, block, ends, chunks)) break;
      } else {
        const pending = this.pending.has(block);
        if (pending && !ends) break;
        chunks.push(...this.encodeTool(block, pending && ends && isIncomplete(finish)));
      }
      this.bufferedBytes -= bytes;
      written++;
    }
    if (written) this.queue = this.queue.slice(written);
    return chunks;
  }
}
