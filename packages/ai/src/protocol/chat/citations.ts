import {
  mapObjectField,
  mapTitle,
  readUrlCitation,
  type JsonObject,
  type MapTitle,
  type UrlCitation,
} from "../shared/citations.ts";
import { ModelError, providerObject } from "../../values/errors.ts";

export function readChatCitations(raw: unknown): UrlCitation[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw))
    throw new ModelError(502, "invalid_upstream", "Invalid Chat annotations");
  return raw.map((value) => {
    const annotation = providerObject(value);
    if (annotation.type !== "url_citation")
      throw new ModelError(502, "conversion_loss", "Unsupported Chat annotation");
    return readUrlCitation({ ...providerObject(annotation.url_citation), type: annotation.type });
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
