import { type UrlCitation } from "../shared/citations.ts";
import { optionalObject } from "../../values/errors.ts";

export function messagesTextCitations(raw: unknown, start: number, length: number): UrlCitation[] {
  if (!Array.isArray(raw) || !length) return [];
  const seen = new Set<string>();
  return raw.flatMap((value) => {
    const { type, url, title } = optionalObject(value);
    if (type !== "web_search_result_location" || typeof url !== "string" || !url || seen.has(url))
      return [];
    seen.add(url);
    return [
      {
        type: "url_citation" as const,
        start_index: start,
        end_index: start + length,
        title: typeof title === "string" ? title : url,
        url,
      },
    ];
  });
}

const convertedCallPrefix = "srvtoolu_gw_";

export function isConvertedCallId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(convertedCallPrefix);
}

export function convertedCallId(id: string): string {
  return convertedCallPrefix + id.replace(/[^A-Za-z0-9]/g, "_");
}

export function messagesSearchCall(id: string, query: string) {
  return {
    type: "server_tool_use",
    id: convertedCallId(id),
    name: "web_search",
    input: { query },
  };
}

export function messagesSearchResult(callId: string, citations: readonly UrlCitation[]) {
  const sources = [...new Map(citations.map((citation) => [citation.url, citation])).values()];
  return {
    type: "web_search_tool_result",
    tool_use_id: callId,
    content: sources.map(({ url, title }) => ({
      type: "web_search_result",
      url,
      title,
      encrypted_content: "",
      page_age: null,
    })),
  };
}
