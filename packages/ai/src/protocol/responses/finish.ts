import { optionalObject } from "../../values/errors.ts";
import { type Finish } from "../ir/finish.ts";

export function responsesIncompleteFinish(body: Record<string, unknown>): Finish {
  const { reason } = optionalObject(
    optionalObject(body.response).incomplete_details ?? body.incomplete_details,
  );
  return reason === "content_filter" ? "content_filter" : "length";
}

export function responsesOutcome(finish: Finish) {
  if (finish === "content_filter")
    return { status: "incomplete" as const, incomplete_details: { reason: "content_filter" } };
  if (finish === "length")
    return { status: "incomplete" as const, incomplete_details: { reason: "max_output_tokens" } };
  return { status: "completed" as const, incomplete_details: null };
}
