import { isIncomplete, type Finish } from "../ir/finish.ts";
import {
  isDetailDelta,
  type StreamDelta,
  type StreamTool,
  type StreamWriterContext,
} from "../ir/stream.ts";
import { hasParsableArguments } from "./output-parts.ts";
import {
  FragmentSize,
  publishTool,
  StreamBlocks,
  type StreamBlock,
  type ToolBlock,
} from "./stream-blocks.ts";

type Entry =
  | {
      delta: StreamDelta;
      block: StreamBlock;
      bytes: number;
      textSize: FragmentSize;
      tool?: undefined;
    }
  | { delta?: undefined; block: ToolBlock; bytes: number; tool: StreamTool };

function queuedDetailBytes(delta: StreamDelta): number {
  let size = 0;
  if (delta.id) size += Buffer.byteLength(delta.id);
  if (delta.query) size += Buffer.byteLength(delta.query);
  if (delta.code) {
    const { id, code, output } = delta.code;
    size += Buffer.byteLength(id) + Buffer.byteLength(code) + Buffer.byteLength(output ?? "");
  }
  const media = delta.audio ?? delta.image;
  if (media) size += Buffer.byteLength(media.data) + Buffer.byteLength(media.mime);
  if (delta.files)
    for (const file of delta.files)
      size +=
        32 +
        Buffer.byteLength(file.id) +
        Buffer.byteLength(file.name) +
        Buffer.byteLength(file.container);
  if (delta.logprobs)
    for (const score of delta.logprobs) {
      size += 16 + Buffer.byteLength(score.token) + (score.bytes?.length ?? 0);
      for (const candidate of score.top)
        size += 16 + Buffer.byteLength(candidate.token) + (candidate.bytes?.length ?? 0);
    }
  return size;
}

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
  private open: ToolBlock | undefined;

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
    const { block, first } = this.blocks.openTool(delta, this.open);
    if (this.open === block) {
      if (!delta.text) return [];
      this.ctx.output.toolDelta(block.tool, undefined, delta.text);
      return this.live!.append(block.index, delta.text);
    }
    if (first) {
      if (this.ctx.delivery === "whole" && !this.pending.size) return this.encodeTool(block, false);
      if (this.ctx.delivery !== "whole") this.pending.set(block, "streaming");
      this.queue.push({ block, tool: block.tool, bytes: 32 });
      this.ctx.output.retain(32);
    }
    const chunks = this.live && this.queue[0]?.block === block ? this.flush() : [];
    this.blocks.retainArguments(block, delta.text);
    return chunks;
  }

  private enqueue(delta: StreamDelta, block: StreamBlock, sealed: boolean): void {
    const previous = this.queue.at(-1);
    const merges =
      !sealed &&
      !isDetailDelta(delta) &&
      previous?.delta !== undefined &&
      previous.block === block &&
      previous.delta.textField === delta.textField &&
      !previous.delta.signature &&
      !previous.delta.redacted;
    const textSize = merges ? previous.textSize : new FragmentSize();
    const bytes = textSize.append(delta.text) + queuedDetailBytes(delta) + (merges ? 0 : 32);
    if (merges) {
      previous.delta.text += delta.text;
      if (delta.logprobs) (previous.delta.logprobs ??= []).push(...delta.logprobs);
      previous.bytes += bytes;
    } else
      this.queue.push({
        delta: { ...delta, ...(delta.logprobs && { logprobs: [...delta.logprobs] }) },
        block,
        bytes,
        textSize,
      });
    this.ctx.output.retain(bytes);
  }

  private encodeTool(block: ToolBlock, truncated: boolean): Uint8Array[] {
    const chunks = this.encoder.tool(block.index, publishTool(block.tool), truncated);
    if (chunks.length) this.ctx.output.tool(block.tool);
    this.blocks.releaseArguments(block);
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
    const chunks = this.flush(finish);
    this.pending.clear();
    return chunks;
  }

  private streamLive(live: LiveToolEncoder, block: ToolBlock, ends: boolean, chunks: Uint8Array[]) {
    const { index, tool } = block;
    if (this.open !== block) {
      if (this.ctx.delivery === "interleaved" && !ends && (!tool.id || !tool.args)) return false;
      chunks.push(...live.open(index, publishTool(tool)));
      this.ctx.output.tool(tool);
      if (tool.args) chunks.push(...live.append(index, tool.args));
      this.blocks.releaseArguments(block);
      this.open = block;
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
      this.ctx.output.release(bytes);
      written++;
    }
    if (written) this.queue = this.queue.slice(written);
    return chunks;
  }
}
