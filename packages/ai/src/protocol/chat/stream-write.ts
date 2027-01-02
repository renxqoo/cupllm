import type { Finish } from "../ir/finish.ts";
import type { TokenLogprob } from "../ir/output-details.ts";
import { isChatPcm } from "../shared/audio-output.ts";
import { encodeOpenAILogprobs } from "../shared/logprobs.ts";
import type { StreamWriter, StreamWriterContext } from "../ir/stream.ts";
import { ThinkingHistory } from "../shared/stream-blocks.ts";
import { encodeThinkingBlock } from "../shared/thinking.ts";
import { publicUsage } from "../usage/public.ts";
import { encodeSSE } from "../wire/sse.ts";
import { chatImage } from "./images.ts";
import { chatCitation } from "./citations.ts";
import { chatFinishReason } from "./finish.ts";
import { createChatToolWriter } from "./stream-tools.ts";

export function createChatStreamWriter(ctx: StreamWriterContext): StreamWriter {
  const { id, model, created, includeChatUsage, output, candidate } = ctx;
  const tools = createChatToolWriter(ctx);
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
          finish_reason: finish && chatFinishReason(finish, tools.legacy),
        },
      ],
      ...(includeChatUsage ? { usage: null } : {}),
    });
  return {
    start: () => [chunk({ role: "assistant" })],
    tool: (index) => tools.tool(index),
    closeTool: (index) => tools.close(index).map((part) => chunk(part)),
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
          if (!isChatPcm(delta.audio)) return output.omit("audio");
          const { data } = delta.audio;
          audioId ??= `audio_${crypto.randomUUID()}`;
          return [chunk({ audio: { id: audioId, data } })];
        }
        case "text":
          output.content(delta);
          return [chunk({ content: delta.text }, null, delta.logprobs)];
        case "refusal":
          output.content(delta);
          return [chunk({ refusal: delta.text })];
        case "reasoning": {
          const history = thinking.observe(delta);
          output.content(delta);
          return [
            chunk(
              delta.signature || delta.redacted
                ? { thinking_blocks: [encodeThinkingBlock({ ...delta, text: history })] }
                : { reasoning_content: delta.text },
            ),
          ];
        }
        case "tool":
          return tools.write(delta).map((part) => chunk(part));
      }
    },
    complete(finish, readUsage, citations, endsStream) {
      const pending = tools.finish(finish);
      const usage = endsStream && includeChatUsage ? readUsage() : undefined;
      return [
        ...(citations.length ? [chunk({ annotations: citations.map(chatCitation) })] : []),
        ...(audioId ? [chunk({ audio: { id: audioId, expires_at: created } })] : []),
        ...pending.map((part) => chunk(part)),
        chunk({}, finish),
        ...(usage
          ? [encodeSSE({ ...envelope, choices: [], usage: publicUsage(usage, "chat") })]
          : []),
        ...(endsStream ? [encodeSSE("[DONE]")] : []),
      ];
    },
  };
}
