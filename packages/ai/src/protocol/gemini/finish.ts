import { finishVocabulary, type Finish } from "../ir/finish.ts";

export const geminiFinishes = finishVocabulary(
  {
    stop: ["STOP", "OTHER", "LANGUAGE", "NO_IMAGE", "IMAGE_OTHER", "FINISH_REASON_UNSPECIFIED"],
    length: ["MAX_TOKENS", "CONTINUATION"],
    content_filter: [
      "SAFETY",
      "RECITATION",
      "BLOCKLIST",
      "PROHIBITED_CONTENT",
      "SPII",
      "IMAGE_SAFETY",
      "IMAGE_PROHIBITED_CONTENT",
      "IMAGE_RECITATION",
      "ESCALATION",
    ],
  },
  [
    "MALFORMED_FUNCTION_CALL",
    "MALFORMED_RESPONSE",
    "UNEXPECTED_TOOL_CALL",
    "TOO_MANY_TOOL_CALLS",
    "MISSING_THOUGHT_SIGNATURE",
  ],
);

export function geminiFinishReason(finish: Finish): string {
  if (finish === "length") return "MAX_TOKENS";
  return finish === "content_filter" ? "SAFETY" : "STOP";
}
