import {
  mapArrayField,
  mapObjectField,
  mapTitle,
  type JsonObject,
  type MapTitle,
} from "../shared/citations.ts";

export function mapResponsesCitationTitles(value: JsonObject, map: MapTitle): JsonObject {
  const annotation = (entry: JsonObject) =>
    entry.type === "url_citation" ? mapTitle(entry, map) : entry;
  const part = (entry: JsonObject) => mapArrayField(entry, "annotations", annotation);
  const item = (entry: JsonObject) => mapArrayField(entry, "content", part);
  const response = (body: JsonObject) => mapArrayField(body, "output", item);
  return mapObjectField(
    mapObjectField(
      mapObjectField(mapObjectField(response(value), "response", response), "item", item),
      "part",
      part,
    ),
    "annotation",
    annotation,
  );
}
