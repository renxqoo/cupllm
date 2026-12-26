import type { Loss } from "../ir/loss.ts";
import type { RequestEncodeContext } from "../ir/request-codec.ts";
import type {
  AudioInputPart,
  DocumentPart,
  Part,
  ToolResultBlock,
  VideoInputPart,
} from "../ir/request.ts";
import type { AudioInputFormat, DocumentSourceKind } from "../../values/vocabulary.ts";
import { stringifyExact } from "../wire/json.ts";

export type ImagePart = Extract<ToolResultBlock, { type: "image" }>;
export type ToolResultPart = Extract<Part, { type: "result" }>;
export type InlineData = { mime: string; data: string };

export function readDataUrl(url: string): InlineData | undefined {
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(url);
  return match ? { mime: match[1]!, data: match[2]! } : undefined;
}

export function dropImageDetail(part: ImagePart, loss: Loss, path = "image.detail"): void {
  if (part.detail) loss.lossy(path);
}

export function acceptDocument(
  part: DocumentPart,
  target: string,
  { options, unsupported }: RequestEncodeContext,
): InlineData | undefined {
  const inline = readDataUrl(part.url);
  const kind: DocumentSourceKind = inline ? "data" : "url";
  if (!options.documentInput?.includes(kind)) unsupported(`document ${kind} input for ${target}`);
  return inline;
}

export function acceptAudio(
  part: AudioInputPart,
  target: string,
  { options, unsupported }: RequestEncodeContext,
): { format: AudioInputFormat; data: string } {
  if (!options.audioInputFormats?.includes(part.format))
    unsupported(`input audio (${part.format}) for ${target}`);
  return { format: part.format, data: part.data };
}

export function acceptVideo(
  part: VideoInputPart,
  target: string,
  { options, unsupported }: RequestEncodeContext,
): InlineData | undefined {
  const inline = readDataUrl(part.url);
  const kind: DocumentSourceKind = inline ? "data" : "url";
  if (!options.videoInput?.includes(kind)) unsupported(`video ${kind} input for ${target}`);
  return inline;
}

export function pdfFilename(title: string | undefined): string {
  if (!title) return "document.pdf";
  return /\.pdf$/i.test(title) ? title : `${title}.pdf`;
}

export function resultText(content: unknown): string {
  return typeof content === "string" ? content : stringifyExact(content);
}

export function mediaLabel(blocks: readonly ToolResultBlock[]): "Images" | "Files" {
  return blocks.some((block) => block.type === "document") ? "Files" : "Images";
}

export function splitToolMedia(
  blocks: readonly ToolResultBlock[],
  loss: Loss,
): { text: string; media: Exclude<ToolResultBlock, { type: "text" }>[] } {
  loss.lossy("function_call_output.image_role", "structured function_call_output");
  const texts: string[] = [];
  const media: Exclude<ToolResultBlock, { type: "text" }>[] = [];
  for (const block of blocks) {
    if (block.type === "text") texts.push(block.text);
    else media.push(block);
  }
  return {
    text: texts.join("\n") || `[Tool returned ${mediaLabel(blocks).toLowerCase()}]`,
    media,
  };
}

export function dropCacheControl(part: Part, loss: Loss): void {
  if (part.cacheControl) loss.lossy("content.cache_control");
}

export function dropReasoningHistory(part: Extract<Part, { type: "reasoning" }>, loss: Loss): void {
  if (part.text || part.signature || part.redacted) loss.lossy("reasoning_history");
}
