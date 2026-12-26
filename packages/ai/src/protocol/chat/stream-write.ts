import type { Finish } from "../ir/finish.ts";
import type { TokenLogprob } from "../ir/output-details.ts";
import { requireChatPcm } from "../shared/audio-output.ts";
import { encodeOpenAILogprobs } from "../shared/logprobs.ts";
import type { StreamWriter, StreamWriterContext } from "../ir/stream.ts";
import { StreamBlocks, ThinkingHistory } from "../shared/stream-blocks.ts";
import { encodeThinkingBlock } from "../shared/thinking.ts";
import { publicUsage } from "../usage/public.ts";
import { encodeSSE } from "../wire/sse.ts";
import { chatImage } from "./images.ts";
import { chatCitation } from "./citations.ts";

export function createChatStreamWriter(ctx: StreamWriterContext): StreamWriter {
  const { id, model, created, includeChatUsage, output, candidate } = ctx;
  const blocks = new StreamBlocks(ctx, { positional: false });
  const thinking = new ThinkingHistory(ctx);
  let images = 0;
  let audioId: string | undefined;
  const envelope = { id, object: "chat.completion.chunk", model, created };
  const chunk = (
    delta: Record<string, unknown>,
    finish: Finish | null = null,
    logprobs?: TokenLogprob[],
  ) =>
    encodeSSE({
      ...envelope,
      choices: [
        {
          index: candidate,
          delta,
          ...(logprobs
            ? { logprobs: { content: encodeOpenAILogprobs(logprobs), refusal: null } }
            : {}),
          finish_reason: finish,
        },
      ],
      ...(includeChatUsage ? { usage: null } : {}),
    });
  return {
    start: () => [chunk({ role: "assistant" })],
    tool: (index) => blocks.tool(index),
    write(delta) {
      switch (delta.type) {
        case "search":
        case "code":
        case "files":
          return [];
        case "image":
          return delta.image ? [chunk({ images: [chatImage(delta.image, images++)] })] : [];
        case "audio": {
          if (!delta.audio) return [];
          const data = requireChatPcm(delta.audio);
          audioId ??= `audio_${crypto.randomUUID()}`;
          return [chunk({ audio: { id: audioId, data } })];
        }
        case "text":
          output.text(delta.text);
          return [chunk({ content: delta.text }, null, delta.logprobs)];
        case "refusal":
          output.text(delta.text);
          return [chunk({ refusal: delta.text })];
        case "reasoning": {
          const history = thinking.observe(delta);
          output.reasoning(delta.text);
          return [
            chunk(
              delta.signature || delta.redacted
                ? { thinking_blocks: [encodeThinkingBlock({ ...delta, text: history })] }
                : { reasoning_content: delta.text },
            ),
          ];
        }
        case "tool": {
          const { block, first } = blocks.openTool(delta);
          output.toolDelta(block.tool, delta.name, delta.text);
          return [
            chunk({
              tool_calls: [
                {
                  index: block.index,
                  ...(first ? { id: block.tool.id, type: "function" } : {}),
                  function: {
                    ...(delta.name ? { name: delta.name } : {}),
                    arguments: delta.text,
                  },
                },
              ],
            }),
          ];
        }
      }
    },
    complete: (finish, usage, citations, endsStream) => [
      ...(citations.length ? [chunk({ annotations: citations.map(chatCitation) })] : []),
      ...(audioId ? [chunk({ audio: { id: audioId, expires_at: created } })] : []),
      chunk({}, finish),
      ...(endsStream && usage && includeChatUsage
        ? [encodeSSE({ ...envelope, choices: [], usage: publicUsage(usage, "chat") })]
        : []),
      ...(endsStream ? [encodeSSE("[DONE]")] : []),
    ],
  };
}
