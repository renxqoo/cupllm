import { type UrlCitation } from "../shared/citations.ts";
import { optionalObject } from "../../values/errors.ts";

function codePoints(value: string): number {
  let length = 0;
  for (const _ of value) length++;
  return length;
}

export function readGrounding(
  raw: unknown,
  text: string,
): { queries: string[]; citations: UrlCitation[] } {
  const metadata = optionalObject(raw);
  const queries = Array.isArray(metadata.webSearchQueries)
    ? metadata.webSearchQueries.filter((query) => typeof query === "string" && query.length > 0)
    : [];
  const chunks = Array.isArray(metadata.groundingChunks) ? metadata.groundingChunks : [];
  const supports = Array.isArray(metadata.groundingSupports) ? metadata.groundingSupports : [];
  const bytes = supports.length ? Buffer.from(text) : undefined;
  const citations = supports.flatMap((value) => {
    const support = optionalObject(value);
    const segment = optionalObject(support.segment);
    const quoted = typeof segment.text === "string" ? segment.text : "";
    const from = Number(segment.startIndex ?? 0);
    const to = Number(segment.endIndex ?? 0);
    const measured = bytes?.subarray(from, to).toString() ?? "";
    let start = from;
    let prefix: string | undefined;
    if (!quoted || measured === quoted) prefix = bytes?.subarray(0, from).toString();
    else {
      start = text.indexOf(quoted);
      prefix = start < 0 ? undefined : text.slice(0, start);
    }
    const content = quoted || measured;
    if (prefix === undefined || !content || !Array.isArray(support.groundingChunkIndices))
      return [];
    const offset = codePoints(prefix);
    return support.groundingChunkIndices.flatMap((index) => {
      const { uri, title } = optionalObject(optionalObject(chunks[Number(index)]).web);
      if (typeof uri !== "string" || !uri) return [];
      return [
        {
          type: "url_citation" as const,
          start_index: offset,
          end_index: offset + codePoints(content),
          title: typeof title === "string" ? title : uri,
          url: uri,
        },
      ];
    });
  });
  return { queries, citations };
}

export function groundingMetadata(
  queries: readonly string[],
  citations: readonly UrlCitation[],
  text: string,
): Record<string, unknown> | undefined {
  if (!queries.length && !citations.length) return undefined;
  const characters = citations.length ? [...text] : [];
  const urls = [...new Map(citations.map((citation) => [citation.url, citation])).values()];
  return {
    webSearchQueries: [...queries],
    groundingChunks: urls.map(({ url, title }) => ({ web: { uri: url, title } })),
    groundingSupports: citations.map((citation) => {
      const quoted = characters.slice(citation.start_index, citation.end_index).join("");
      const startIndex = Buffer.byteLength(characters.slice(0, citation.start_index).join(""));
      return {
        segment: { startIndex, endIndex: startIndex + Buffer.byteLength(quoted), text: quoted },
        groundingChunkIndices: [urls.findIndex(({ url }) => url === citation.url)],
      };
    }),
  };
}
