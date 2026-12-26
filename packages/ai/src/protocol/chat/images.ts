import { optionalObject, text } from "../../values/errors.ts";
import type { GeneratedImage } from "../ir/output-details.ts";
import { readDataUrl } from "../shared/media.ts";

export function readChatImages(value: unknown): GeneratedImage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const image = readDataUrl(text(optionalObject(optionalObject(raw).image_url).url));
    return image ? [image] : [];
  });
}

export function chatImage({ mime, data }: GeneratedImage, index: number) {
  return { type: "image_url", index, image_url: { url: `data:${mime};base64,${data}` } };
}
