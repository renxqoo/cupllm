import { optionalObject } from "../../values/errors.ts";
import type { DocumentPart, Part, ToolResultBlock, VideoInputPart } from "../ir/request.ts";

type Reject = (field: string) => never;
type DocumentLabels = { title?: unknown; context?: unknown };
type TextPart = Extract<Part, { type: "text" }>;

const pdf = "application/pdf";
const base64Data = /^[A-Za-z0-9+/]+={0,2}$/;
const dataUrl = /^data:([^;,]+)(?:;[^;,]+)*;base64,([\s\S]*)$/i;
const inlineTextDataUrl = /^data:([^;,]+)(?:;([^,]*))?,([\s\S]*)$/i;
const extensionTypes: Readonly<Record<string, string>> = {
  "3gp": "video/3gpp",
  avi: "video/avi",
  bmp: "image/bmp",
  flv: "video/x-flv",
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  mov: "video/quicktime",
  mp4: "video/mp4",
  mpeg: "video/mpeg",
  mpg: "video/mpg",
  pdf,
  png: "image/png",
  webm: "video/webm",
  webp: "image/webp",
  wmv: "video/wmv",
};

export function mediaTypeFromUrl(url: string, fallback: string): string {
  const extension = /\.([A-Za-z0-9]+)(?:[?#]|$)/.exec(url.replace(/^[a-z]+:\/\/[^/]*/i, ""))?.[1];
  return (extension && extensionTypes[extension.toLowerCase()]) || fallback;
}

export function isRemoteUrl(url: string): boolean {
  return /^https?:\/\/[^\s/]+(?:[/?#][^\s]*)?$/i.test(url);
}

export function isProviderFileUri(url: string): boolean {
  return !isRemoteUrl(url) || /\/v\d+(?:alpha|beta)?\d*\/files\//.test(url);
}

function normalizeMediaType(mime: string): string {
  return mime.trim().toLowerCase().split(";", 1)[0]!.trim();
}

export function isDocumentMediaType(mime: unknown): mime is string {
  if (typeof mime !== "string") return false;
  const normalized = normalizeMediaType(mime);
  return normalized === pdf || isTextMediaType(normalized);
}

function isTextMediaType(mime: string): boolean {
  const normalized = normalizeMediaType(mime);
  return /^text\/[a-z0-9.+-]+$/.test(normalized) || normalized === "application/json";
}

function readLabels({ title, context }: DocumentLabels) {
  return {
    ...(typeof title === "string" && title ? { title } : {}),
    ...(typeof context === "string" && context ? { context } : {}),
  };
}

export function documentLabels({ title, context }: { title?: string; context?: string }): string[] {
  return [...(title ? [`Document: ${title}`] : []), ...(context ? [context] : [])];
}

export function textDocument(text: string, labels: DocumentLabels = {}): TextPart {
  return { type: "text", text: [...documentLabels(readLabels(labels)), text].join("\n\n") };
}

function decodeTextData(data: string): string | undefined {
  const compact = data.replace(/\s+/g, "");
  if (!compact || !base64Data.test(compact)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(compact, "base64"));
  } catch {
    return undefined;
  }
}

export function readInlineText(
  value: unknown,
  mediaType?: unknown,
): { prefix: string; text: string; base64: boolean } | undefined {
  if (typeof value !== "string") return undefined;
  const url = inlineTextDataUrl.exec(value);
  if (url) {
    const mime = url[1] ?? "";
    if (!isTextMediaType(mime)) return undefined;
    const params = (url[2] ?? "").toLowerCase().split(";");
    const isBase64 = params.includes("base64");
    const data = url[3]!;
    const prefix = value.slice(0, value.length - data.length);
    if (isBase64) {
      const text = decodeTextData(data);
      return text === undefined ? undefined : { prefix, text, base64: true };
    }
    try {
      return { prefix, text: decodeURIComponent(data), base64: false };
    } catch {
      return { prefix, text: data, base64: false };
    }
  }
  if (typeof mediaType !== "string" || !isTextMediaType(mediaType)) return undefined;
  const text = decodeTextData(value);
  return text === undefined ? undefined : { prefix: "", text, base64: true };
}

export function inlineDocument(
  mime: unknown,
  data: unknown,
  labels: DocumentLabels,
  unsupported: Reject,
): DocumentPart | TextPart {
  if (!isDocumentMediaType(mime)) return unsupported("document media type");
  if (typeof data !== "string" || !base64Data.test(data)) return unsupported("document data");
  if (mime !== pdf)
    return textDocument(decodeTextData(data) ?? unsupported("document text encoding"), labels);
  return { type: "document", url: `data:${pdf};base64,${data}`, ...readLabels(labels) };
}

export function remoteDocument(
  url: unknown,
  labels: DocumentLabels,
  unsupported: Reject,
): DocumentPart {
  if (typeof url !== "string" || isProviderFileUri(url)) return unsupported("document source");
  return { type: "document", url, ...readLabels(labels) };
}

export function decodeOpenAIFile(
  file: Record<string, unknown>,
  unsupported: Reject,
): DocumentPart | TextPart {
  if (file.file_id !== undefined && file.file_id !== null) return unsupported("content.file_id");
  const { filename, file_data: data, file_url: url } = file;
  if (typeof url === "string" && url) {
    if (data) return unsupported("content.file_url");
    return remoteDocument(url, { title: filename }, unsupported);
  }
  if (typeof data !== "string") return unsupported("content.file_data");
  const inline = dataUrl.exec(data);
  const mime = inline ? inline[1] : /\.pdf$/i.test(String(filename)) ? pdf : undefined;
  return inlineDocument(mime, inline ? inline[2] : data, { title: filename }, unsupported);
}

export function decodeMessagesDocument(
  part: Record<string, unknown>,
  unsupported: Reject,
): DocumentPart | TextPart {
  const source = optionalObject(part.source);
  switch (source.type) {
    case "base64":
      return inlineDocument(source.media_type, source.data, part, unsupported);
    case "url":
      return remoteDocument(source.url, part, unsupported);
    case "text":
      if (typeof source.data !== "string") return unsupported("document source");
      return textDocument(source.data, part);
    case "content": {
      const { content } = source;
      if (typeof content === "string") return textDocument(content, part);
      if (!Array.isArray(content)) return unsupported("document source");
      const texts = content.map((raw) => {
        const { type, text } = optionalObject(raw);
        return type === "text" && typeof text === "string" ? text : unsupported("document source");
      });
      return textDocument(texts.join("\n"), part);
    }
    default:
      return unsupported(`document source ${String(source.type)}`);
  }
}

export function isVideoMediaType(mime: unknown): mime is string {
  return typeof mime === "string" && /^video\/[a-z0-9.+-]+$/.test(mime);
}

export function readVideoUrl(url: unknown, unsupported: Reject): VideoInputPart {
  if (typeof url !== "string") return unsupported("video source");
  const inline = /^data:(video\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/]+={0,2}$/.exec(url);
  if (inline) return { type: "video", url, mime: inline[1]! };
  if (isProviderFileUri(url)) return unsupported("video source");
  return { type: "video", url, mime: mediaTypeFromUrl(url, "video/mp4") };
}

export function imageMediaType(mime: unknown, unsupported: Reject): string {
  return typeof mime === "string" && /^image\/(?:png|jpeg|gif|webp)$/.test(mime)
    ? mime
    : unsupported("image media type");
}

export function inlineImage(
  data: unknown,
  mime: unknown,
  unsupported: Reject,
): Extract<ToolResultBlock, { type: "image" }> {
  if (typeof data !== "string" || typeof mime !== "string") return unsupported("image source");
  return { type: "image", url: `data:${imageMediaType(mime, unsupported)};base64,${data}`, mime };
}
