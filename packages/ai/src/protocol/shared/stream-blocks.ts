import { ModelError } from "../../values/errors.ts";
import { newCallId } from "../ir/response.ts";
import type { StreamDelta, StreamTool, StreamWriterContext } from "../ir/stream.ts";

const maxBlocks = 4096;

export class FragmentSize {
  bytes = 0;
  private high = false;

  append(text: string): number {
    if (!text) return 0;
    const paired = this.high && (text.charCodeAt(0) & 0xfc00) === 0xdc00;
    this.high = (text.charCodeAt(text.length - 1) & 0xfc00) === 0xd800;
    const delta = Buffer.byteLength(text) - (paired ? 2 : 0);
    this.bytes += delta;
    return delta;
  }
}

export interface StreamBlock {
  index: number;
  readonly type: StreamDelta["type"];
  text: string;
}

export type ContentBlock = StreamBlock & { readonly tool?: undefined };
export type ToolBlock = StreamBlock & {
  readonly tool: StreamTool;
  argumentSize: FragmentSize | undefined;
  readonly nameSize: FragmentSize;
  alias?: string | undefined;
};

export function publishTool(tool: StreamTool): StreamTool {
  tool.id ||= newCallId();
  return tool;
}

interface BlockOptions {
  readonly positional: boolean;
  readonly defersTools?: boolean;
}

export class StreamBlocks {
  private readonly bySource = new Map<string, ContentBlock>();
  private readonly toolsBySource = new Map<number, ToolBlock>();
  private last: StreamBlock | undefined;
  private nextIndex = 0;
  private count = 0;

  constructor(
    private readonly ctx: Pick<StreamWriterContext, "output">,
    private readonly options: BlockOptions,
  ) {}

  get toolCount(): number {
    return this.toolsBySource.size;
  }

  reserve(): number {
    this.countBlock();
    return this.nextIndex++;
  }

  tool(sourceIndex: number): StreamTool | undefined {
    return this.toolsBySource.get(sourceIndex)?.tool;
  }

  toolBlock(sourceIndex: number): ToolBlock | undefined {
    return this.toolsBySource.get(sourceIndex);
  }

  openContent(delta: StreamDelta): { block: ContentBlock; first: boolean } {
    const key = `${delta.type}:${delta.index}`;
    const known = this.bySource.get(key);
    if (known && (!this.options.positional || this.last === known))
      return { block: known, first: false };
    const block: ContentBlock = { index: this.reserve(), type: delta.type, text: "" };
    this.bySource.set(key, block);
    this.last = block;
    return { block, first: true };
  }

  openTool(delta: StreamDelta, published?: ToolBlock): { block: ToolBlock; first: boolean } {
    const { output } = this.ctx;
    let block = this.toolsBySource.get(delta.index);
    const first = !block;
    if (!block) {
      const tool = { id: "", name: "", args: "" };
      if (this.options.defersTools) this.countBlock();
      block = {
        index: this.options.defersTools ? (delta.toolOrder ?? delta.index) : this.reserve(),
        type: "tool",
        text: "",
        tool,
        argumentSize: new FragmentSize(),
        nameSize: new FragmentSize(),
      };
      this.toolsBySource.set(delta.index, block);
      if (!this.options.defersTools) this.last = block;
    }
    const { tool } = block;
    if (block.argumentSize) tool.args += delta.text;
    if (block === published) {
      if (delta.name || (delta.id && delta.id !== tool.id)) output.adaptations.add("tool_identity");
      return { block, first };
    }
    if (delta.id && delta.id !== tool.id) {
      output.retain(Buffer.byteLength(delta.id));
      tool.id = delta.id;
    }
    if (delta.name) {
      output.retain(block.nameSize.append(delta.name));
      const raw = (block.alias ?? tool.name) + delta.name;
      tool.name = output.restoreToolName(raw);
      block.alias = tool.name === raw ? undefined : raw;
      if (block.alias)
        output.retain(Math.max(0, Buffer.byteLength(tool.name) - Buffer.byteLength(raw)));
    }
    return { block, first };
  }

  retainArguments(block: ToolBlock, text: string): void {
    if (block.argumentSize && text) this.ctx.output.retain(block.argumentSize.append(text));
  }

  releaseArguments(block: ToolBlock): void {
    if (!block.argumentSize) return;
    this.ctx.output.release(block.argumentSize.bytes);
    block.argumentSize = undefined;
    block.tool.args = "";
  }

  private countBlock(): void {
    if (++this.count > maxBlocks)
      throw new ModelError(502, "invalid_upstream", "Stream block count is out of range");
  }

  placeDeferredTools(): ToolBlock[] {
    return [...this.toolsBySource.values()]
      .sort((left, right) => left.index - right.index)
      .map((block) => {
        block.index = this.nextIndex++;
        publishTool(block.tool);
        return block;
      });
  }
}

export class ThinkingHistory {
  private readonly bySource = new Map<number, string>();

  constructor(private readonly ctx: Pick<StreamWriterContext, "signsReasoning" | "output">) {}

  observe(delta: StreamDelta): string {
    if (!this.ctx.signsReasoning) return "";
    const previous = this.bySource.get(delta.index) ?? "";
    if (delta.signature || delta.redacted) return previous;
    this.ctx.output.retain(Buffer.byteLength(delta.text));
    this.bySource.set(delta.index, previous + delta.text);
    return "";
  }
}
