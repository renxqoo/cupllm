import { copyExact } from "../wire/json.ts";
import { optionalObject } from "../../values/errors.ts";
import type { Adaptations } from "../ir/adaptations.ts";

export type UrlCitation = {
  type: "url_citation";
  start_index: number;
  end_index: number;
  title: string;
  url: string;
};

export function citationBytes(citation: UrlCitation): number {
  return Buffer.byteLength(citation.title) + Buffer.byteLength(citation.url) + 64;
}

export function isUrlCitation(raw: unknown): raw is UrlCitation {
  const { type, start_index, end_index, title, url } = optionalObject(raw);
  return (
    type === "url_citation" &&
    typeof start_index === "number" &&
    typeof end_index === "number" &&
    Number.isSafeInteger(start_index) &&
    Number.isSafeInteger(end_index) &&
    start_index >= 0 &&
    end_index >= start_index &&
    typeof title === "string" &&
    typeof url === "string"
  );
}

function readPosition(value: unknown): number {
  const position = Math.trunc(Number(value ?? 0));
  return Number.isSafeInteger(position) ? Math.max(0, position) : 0;
}

export function readUrlCitation(raw: unknown, adaptations?: Adaptations): UrlCitation | undefined {
  const { type, start_index, end_index, title, url } = optionalObject(raw);
  if (!isUrlCitation(raw)) adaptations?.add("citation");
  if (type !== "url_citation" || typeof url !== "string") return undefined;
  const start = readPosition(start_index);
  return {
    type,
    start_index: start,
    end_index: Math.max(start, readPosition(end_index)),
    title: typeof title === "string" ? title : url,
    url,
  };
}

export function offsetCitation(citation: UrlCitation, offset: number, length: number): UrlCitation {
  return {
    ...citation,
    start_index: Math.min(citation.start_index, length) + offset,
    end_index: Math.min(citation.end_index, length) + offset,
  };
}

export type JsonObject = Record<string, unknown>;

export type MapTitle = (title: string) => string;

export function createCitationTitleRewrites() {
  const occurrences = new Map<string, number>();
  const replacements = new Map<string, string>();
  let growth = 0;

  return {
    collect(title: string): string {
      occurrences.set(title, (occurrences.get(title) ?? 0) + 1);
      return title;
    },
    approve(title: string, replacement: string, growthLimit: number): void {
      const count = occurrences.get(title);
      if (title === replacement || count === undefined) return;
      const bytes =
        Buffer.byteLength(JSON.stringify(replacement)) - Buffer.byteLength(JSON.stringify(title));
      const additionalBytes = Math.max(0, bytes) * count;
      if (growth + additionalBytes > growthLimit) replacements.set(title, "");
      else {
        growth += additionalBytes;
        replacements.set(title, replacement);
      }
    },
    replace: (title: string) => replacements.get(title) ?? title,
    get changed() {
      return replacements.size > 0;
    },
  };
}

export function mapObjectField(
  value: JsonObject,
  field: string,
  map: (entry: JsonObject) => JsonObject,
) {
  const entry = optionalObject(value[field]);
  const mapped = map(entry);
  return mapped === entry ? value : copyExact(value, { ...value, [field]: mapped });
}

export function mapArrayField(
  value: JsonObject,
  field: string,
  map: (entry: JsonObject) => JsonObject,
) {
  const entries = value[field];
  if (!Array.isArray(entries)) return value;
  let changed = false;
  const mapped = entries.map((raw) => {
    const entry = optionalObject(raw);
    const result = map(entry);
    changed ||= result !== entry;
    return result === entry ? raw : result;
  });
  return changed ? copyExact(value, { ...value, [field]: mapped }) : value;
}

export function mapTitle(value: JsonObject, map: MapTitle): JsonObject {
  if (typeof value.title !== "string" || !value.title) return value;
  const title = map(value.title);
  return title === value.title ? value : copyExact(value, { ...value, title });
}

export function characterCount(text: string): number {
  if (!/[\ud800-\udfff]/.test(text)) return text.length;
  let count = 0;
  for (const _ of text) count++;
  return count;
}

export function readSearchQuery(action: unknown): string {
  const { query, queries } = optionalObject(action);
  if (typeof query === "string") return query;
  const first = Array.isArray(queries) ? queries[0] : undefined;
  return typeof first === "string" ? first : "";
}
