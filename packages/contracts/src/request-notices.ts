import { z } from "zod";

export const REQUEST_NOTICE_CODES = [
  "audio",
  "candidate_index",
  "citation",
  "final_snapshot",
  "generated_file",
  "image",
  "invalid_utf8",
  "late_error",
  "logprobs",
  "missing_end",
  "reasoning",
  "refusal",
  "repaired_event",
  "text",
  "tool_arguments",
  "tool_identity",
  "tool_index",
  "trailing_event",
  "unknown_content",
  "unreadable_event",
  "usage_conflict",
  "customer_unpriced",
  "supplier_unpriced",
  "request_fields_dropped",
] as const;

export type RequestNoticeCode = (typeof REQUEST_NOTICE_CODES)[number];

export type RequestNotice = {
  readonly code: RequestNoticeCode;
  readonly detail?: string | undefined;
};

export const requestNoticeCodeSchema = z.enum(REQUEST_NOTICE_CODES);
