import {
  mapObjectField,
  mapTitle,
  readUrlCitation,
  type JsonObject,
  type MapTitle,
  type UrlCitation,
} from "../shared/citations.ts";
import { optionalObject } from "../../values/errors.ts";
import type { Adaptations } from "../ir/adaptations.ts";

export function readChatCitations(raw: unknown, adaptations: Adaptations): UrlCitation[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    adaptations.add("citation");
    return [];
  }
  return raw.flatMap((value) => {
    const { type, url_citation: citation } = optionalObject(value);
    return readUrlCitation({ ...optionalObject(citation), type }, adaptations) ?? [];
  });
}

export function chatCitation({ type, ...url_citation }: UrlCitation) {
  return { type, url_citation };
}

export function mapChatCitationTitle(value: JsonObject, map: MapTitle): JsonObject {
  return value.type === "url_citation"
    ? mapObjectField(value, "url_citation", (citation) => mapTitle(citation, map))
    : value;
}
