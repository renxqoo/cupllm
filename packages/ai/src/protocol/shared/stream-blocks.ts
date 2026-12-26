import { ModelError } from "../../values/errors.ts";
import { newCallId } from "../ir/response.ts";
import type { StreamDelta, StreamTool, StreamWriterContext } from "../ir/stream.ts";

const maxBlocks = 4096;

export interface StreamBlock {
  index: number;
  readonly type: StreamDelta["type"];
  text: string;
}

export type ContentBlock = StreamBlock & { readonly tool?: undefined };
export type ToolBlock = StreamBlock & { readonly tool: StreamTool };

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
    private readonly ctx: Pick<StreamWriterContext, "delivery" | "output">,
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

  openTool(delta: StreamDelta): { block: ToolBlock; first: boolean } {
    const { delivery, output } = this.ctx;
    output.retain(
      Buffer.byteLength(delta.text) +
        (delta.name ? Buffer.byteLength(delta.name) : 0) +
        (delta.id ? Buffer.byteLength(delta.id) : 0),
    );
    let block = this.toolsBySource.get(delta.index);
    const first = !block;
    if (!block) {
      const tool = { id: "", name: "", args: "" };
      if (this.options.defersTools) this.countBlock();
      block = {
        index: this.options.defersTools ? -1 : this.reserve(),
        type: "tool",
        text: "",
        tool,
      };
      this.toolsBySource.set(delta.index, block);
      if (!this.options.defersTools) this.last = block;
    }
    const { tool } = block;
    if (delta.id) tool.id = delta.id;
    else if (delivery !== "interleaved") tool.id ||= newCallId();
    if (delta.name) tool.name += delta.name;
    tool.args += delta.text;
    return { block, first };
  }

  private countBlock(): void {
    if (++this.count > maxBlocks)
      throw new ModelError(502, "invalid_upstream", "Stream block count is out of range");
  }

  placeDeferredTools(): ToolBlock[] {
    return [...this.toolsBySource]
      .sort(([left], [right]) => left - right)
      .map(([, block]) => {
        block.index = this.nextIndex++;
        block.tool.id ||= newCallId();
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
