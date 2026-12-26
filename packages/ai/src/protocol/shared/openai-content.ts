import type { RequestDecodeContext } from "../ir/request-codec.ts";
import { type CacheControl, type Part, type ToolResultBlock } from "../ir/request.ts";
import { decodeInlineAudio } from "./audio.ts";
import { takeCacheControl } from "./cache-control.ts";
import { readVideoUrl } from "./document.ts";
import {
  isOpenAITextHistoryPart,
  openAITextHistoryMetadata,
  validateTextHistoryMetadata,
} from "./text-history.ts";
import { object, optionalObject, text } from "../../values/errors.ts";

export const isValidToolResultImageUrl = (url: string): boolean =>
  /^https?:\/\/[^\s/]+(?:[/?#][^\s]*)?$/i.test(url) ||
  /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(url);

type FileReader = (
  part: Record<string, unknown>,
  ctx: RequestDecodeContext,
) => ToolResultBlock | undefined;

export function createOpenAIContentDecoder(
  ctx: RequestDecodeContext,
  readFile: FileReader,
  outputTextType?: string,
) {
  const { mode, list, onlyKeys, recordDrop, unsupported } = ctx;
  const readPart = (
    entry: unknown,
  ): { part: Record<string, unknown>; cache: { cacheControl?: CacheControl } } => {
    const { rest: part, cacheControl } = takeCacheControl(object(entry), "content", ctx);
    return { part, cache: cacheControl ? { cacheControl } : {} };
  };
  const openaiPart = (part: Record<string, unknown>, role?: unknown): ToolResultBlock => {
    if (isOpenAITextHistoryPart(part.type)) {
      const responsesOutput = part.type === outputTextType;
      const validateMetadata = mode === "compat" || (responsesOutput && role === "assistant");
      const allowedKeys = ["type", "text"];
      if (validateMetadata) {
        allowedKeys.push(...openAITextHistoryMetadata);
      } else if (responsesOutput && Array.isArray(part.annotations) && !part.annotations.length) {
        allowedKeys.push("annotations");
      }
      onlyKeys(part, allowedKeys, "content");
      if (validateMetadata) {
        validateTextHistoryMetadata(part, openAITextHistoryMetadata, "content", ctx);
      }
      if (typeof part.text !== "string") return unsupported("content.text");
      return { type: "text", text: part.text };
    }
    if (part.type === "image_url" || part.type === "input_image") {
      onlyKeys(part, ["type", "image_url", "detail"], "content");
      const image = optionalObject(part.image_url);
      onlyKeys(image, ["url", "detail"], "image_url");
      const url = text(image.url ?? part.image_url);
      const requested = image.detail || part.detail;
      if (!url || (image.detail && part.detail && image.detail !== part.detail))
        return unsupported("image detail/source");
      let detail: "low" | "high" | undefined;
      if (requested === "low" || requested === "high") detail = requested;
      else if (requested === "original" && mode === "compat") {
        recordDrop("image.detail");
        detail = "high";
      } else if (requested && requested !== "auto") return unsupported("image detail/source");
      return {
        type: "image",
        url,
        mime: /^data:([^;]+)/.exec(url)?.[1] ?? "image/jpeg",
        ...(detail ? { detail } : {}),
      };
    }
    const file = readFile(part, ctx);
    if (file) return file;
    onlyKeys(part, ["type"], "content");
    return unsupported(`content type ${text(part.type)}`);
  };
  const openaiParts = (content: unknown): (ToolResultBlock & { cacheControl?: CacheControl })[] => {
    if (content === null || content === undefined) return [];
    if (typeof content === "string") return [{ type: "text", text: content }];
    return list(content).map((entry) => {
      const { part, cache } = readPart(entry);
      return { ...openaiPart(part), ...cache };
    });
  };
  const openaiMessageParts = (content: unknown, role: unknown): Part[] => {
    if (role === "user" && Array.isArray(content)) {
      return content.map((entry): Part => {
        const { part, cache } = readPart(entry);
        if (part.type === "video_url") {
          onlyKeys(part, ["type", "video_url"], "content");
          const video = optionalObject(part.video_url);
          onlyKeys(video, ["url"], "content.video_url");
          return readVideoUrl(video.url, unsupported);
        }
        if (part.type !== "input_audio") return { ...openaiPart(part), ...cache };
        onlyKeys(part, ["type", "input_audio"], "content");
        const audio = optionalObject(part.input_audio);
        onlyKeys(audio, ["format", "data"], "content.input_audio");
        return decodeInlineAudio(audio.format, audio.data, "content.input_audio", unsupported);
      });
    }
    if (role !== "assistant" || !Array.isArray(content)) return openaiParts(content);
    const result: Part[] = [];
    for (const entry of content) {
      const { part, cache } = readPart(entry);
      if (part.type === "refusal") {
        onlyKeys(part, ["type", "refusal"], "content");
        if (typeof part.refusal !== "string") return unsupported("content.refusal");
        result.push({ type: "refusal", text: part.refusal });
      } else {
        result.push({ ...openaiPart(part, role), ...cache });
      }
    }
    return result;
  };
  const toolResultContent = (output: unknown) => {
    if (!Array.isArray(output)) return { content: output };
    const parts = openaiParts(output);
    const cacheControl = parts.findLast((part) => part.cacheControl)?.cacheControl;
    const cache = cacheControl ? { cacheControl } : {};
    const blocks = parts.map(({ cacheControl: _cacheControl, ...block }): ToolResultBlock => block);
    if (blocks.some((part) => part.type !== "text")) {
      for (const part of blocks) {
        if (part.type === "image" && !isValidToolResultImageUrl(part.url))
          unsupported("tool result image source");
      }
      return { blocks, ...cache };
    }
    return {
      content: blocks.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
      ...cache,
    };
  };
  return { openaiMessageParts, toolResultContent };
}
