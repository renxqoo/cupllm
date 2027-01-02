import type { Finish } from "../ir/finish.ts";
import type { StreamDelta, StreamWriterContext } from "../ir/stream.ts";
import { publishTool, StreamBlocks, type ToolBlock } from "../shared/stream-blocks.ts";
import { isLegacyRequest, readFinishedInput } from "./client-tools.ts";

type ChatDelta = Record<string, unknown>;

export function createChatToolWriter(ctx: StreamWriterContext) {
  const { output, toolBindings: bindings } = ctx;
  const legacy = isLegacyRequest(bindings);
  const blocks = new StreamBlocks(ctx, { positional: false });
  const held = new Set<ToolBlock>();

  function callDelta({ index }: ToolBlock, call: ChatDelta): ChatDelta {
    return { tool_calls: [{ index, ...call }] };
  }

  function functionDelta(block: ToolBlock, first: boolean, name: string | undefined, args: string) {
    output.toolDelta(block.tool, name, args);
    blocks.releaseArguments(block);
    const fn = { ...(name ? { name } : {}), arguments: args };
    if (legacy) return { function_call: fn };
    return callDelta(block, {
      ...(first ? { id: publishTool(block.tool).id, type: "function" } : {}),
      function: fn,
    });
  }

  function release(block: ToolBlock, finish: Finish): ChatDelta[] {
    const { name, args } = block.tool;
    if (bindings?.get(name)?.type !== "custom_tool_call") {
      held.delete(block);
      return [functionDelta(block, true, name, args)];
    }
    const input = readFinishedInput(args, finish);
    if (input === undefined) return [];
    held.delete(block);
    output.toolDelta(block.tool, name, input);
    blocks.releaseArguments(block);
    return [
      callDelta(block, { id: publishTool(block.tool).id, type: "custom", custom: { name, input } }),
    ];
  }

  function canRelease(block: ToolBlock): boolean {
    const { id, name, args } = block.tool;
    if (!bindings || !bindings.has(name) || bindings.get(name)?.type === "custom_tool_call")
      return false;
    if (ctx.delivery !== "interleaved") return true;
    if (!id && !legacy) return false;
    if (!args)
      for (const other of bindings.keys())
        if (other !== name && other.startsWith(name)) return false;
    return true;
  }

  return {
    legacy,
    tool: (index: number) => blocks.tool(index),
    write(delta: StreamDelta): ChatDelta[] {
      const { block, first } = blocks.openTool(delta);
      if (legacy && block.index > 0) {
        blocks.releaseArguments(block);
        return [];
      }
      if (first && bindings && (!legacy || ctx.delivery === "interleaved")) held.add(block);
      if (!held.has(block))
        return [functionDelta(block, first, first ? block.tool.name : delta.name, delta.text)];
      if (!canRelease(block)) {
        blocks.retainArguments(block, delta.text);
        return [];
      }
      return release(block, "stop");
    },
    close(sourceIndex: number): ChatDelta[] {
      const block = blocks.toolBlock(sourceIndex);
      return block && held.has(block) ? release(block, "length") : [];
    },
    finish: (finish: Finish): ChatDelta[] => [...held].flatMap((block) => release(block, finish)),
  };
}
