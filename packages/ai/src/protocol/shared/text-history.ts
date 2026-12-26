import type { Loss } from "../ir/loss.ts";
import { isPlainObject, optionalObject } from "../../values/errors.ts";
import { isUrlCitation } from "./citations.ts";
import { isFileCitation } from "./generated-files.ts";

export const openAITextHistoryMetadata = ["annotations", "logprobs"] as const;
export const anthropicTextHistoryMetadata = ["citations"] as const;

export function isOpenAITextHistoryPart(type: unknown): boolean {
  return type === "text" || type === "input_text" || type === "output_text";
}

function isMetadataList(value: unknown): boolean {
  return value === null || (Array.isArray(value) && value.every(isPlainObject));
}

function isChatLogprobs(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    Object.keys(value).length > 0 &&
    Object.entries(value).every(
      ([key, entries]) => (key === "content" || key === "refusal") && isMetadataList(entries),
    )
  );
}

export function validateTextHistoryMetadata(
  part: Record<string, unknown>,
  fields: readonly string[],
  parent: "content" | "message",
  { mode, recordDrop, unsupported }: Loss,
): void {
  for (const field of fields) {
    const value = part[field];
    if (value === undefined) continue;
    if (mode === "compat" && (value === null || (Array.isArray(value) && !value.length))) continue;
    const path = `${parent}.${field}`;
    if (mode === "compat") {
      if (
        !isMetadataList(value) &&
        !(parent === "message" && field === "logprobs" && isChatLogprobs(value))
      )
        unsupported(path);
      recordDrop(path);
    } else {
      if (field === "citations" || (field === "logprobs" && parent === "message"))
        unsupported(path);
      if (
        !Array.isArray(value) ||
        (field === "annotations" &&
          !value.every((raw) => {
            if (parent === "content") return isUrlCitation(raw) || isFileCitation(raw);
            const annotation = optionalObject(raw);
            return isUrlCitation({
              ...optionalObject(annotation.url_citation),
              type: annotation.type,
            });
          }))
      )
        unsupported(path);
    }
  }
}
