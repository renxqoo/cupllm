import type { StreamWriter, StreamWriterContext } from "../ir/stream.ts";
import { OrderedStream } from "../shared/ordered-stream.ts";
import { parseCallArguments } from "../shared/output-parts.ts";
import { sealReasoning } from "../shared/reasoning-seal.ts";
import { ThinkingHistory } from "../shared/stream-blocks.ts";
import { publicUsage } from "../usage/public.ts";
import { trackExactChild } from "../wire/json.ts";
import { encodeSSE } from "../wire/sse.ts";
import { geminiCodeParts } from "./code-execution.ts";
import { geminiFinishReason } from "./finish.ts";
import { groundingMetadata } from "./grounding.ts";
import { geminiLogprobs } from "./logprobs.ts";

export function createGeminiStreamWriter(ctx: StreamWriterContext): StreamWriter {
  const { output, candidate: index } = ctx;
  const candidate = (parts: Record<string, unknown>[], details: Record<string, unknown> = {}) => ({
    candidates: [{ index, content: { role: "model", parts }, ...details }],
  });
  const thinking = new ThinkingHistory(ctx);
  const queries: string[] = [];
  let answer = "";
  let refused = false;
  const ordered = new OrderedStream(
    ctx,
    {
      content(delta) {
        if (delta.type === "search" || delta.type === "files") return [];
        if (delta.code) return [encodeSSE(candidate(geminiCodeParts(delta.code)))];
        const media = delta.image ?? delta.audio;
        if (media) {
          const { mime, data } = media;
          return [encodeSSE(candidate([{ inlineData: { mimeType: mime, data } }]))];
        }
        if (delta.type !== "reasoning") {
          output.content(delta);
          return [
            encodeSSE(candidate([{ text: delta.text }], geminiLogprobs(delta.logprobs ?? []))),
          ];
        }
        output.content(delta);
        const thoughtSignature = sealReasoning(thinking.observe(delta), delta);
        return [
          encodeSSE(
            candidate([
              {
                text: delta.text,
                thought: true,
                ...(thoughtSignature ? { thoughtSignature } : {}),
              },
            ]),
          ),
        ];
      },
      tool(_index, tool, truncated) {
        const args = parseCallArguments(tool.args);
        if (!args) return truncated ? [] : output.omit("tool_arguments");
        const frame = candidate([{ functionCall: { id: tool.id, name: tool.name, args } }]);
        return [encodeSSE(trackExactChild(frame, args))];
      },
    },
    false,
  );
  return {
    start: () => [],
    tool: (index) => ordered.blocks.tool(index),
    truncateTool: (index) => ordered.truncateTool(index),
    closeTool: (closed) => ordered.closeTool(closed),
    write(delta) {
      if (delta.type === "search" && delta.query) queries.push(delta.query);
      if (delta.type === "text" && answer.length + delta.text.length <= output.limit)
        answer += delta.text;
      if (delta.type !== "refusal") return ordered.write(delta);
      refused = true;
      return ordered.write({ ...delta, type: "text" });
    },
    complete(reason, readUsage, citations, endsStream) {
      const finish = refused ? "content_filter" : reason;
      const grounding = groundingMetadata(queries, citations, answer);
      const pending = ordered.finish(finish);
      const usage = endsStream ? readUsage() : undefined;
      return [
        ...pending,
        encodeSSE({
          ...candidate([], {
            finishReason: geminiFinishReason(finish),
            ...(grounding ? { groundingMetadata: grounding } : {}),
          }),
          ...(usage ? { usageMetadata: publicUsage(usage, "gemini") } : {}),
        }),
      ];
    },
  };
}
