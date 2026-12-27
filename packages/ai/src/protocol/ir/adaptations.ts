import { ModelError } from "../../values/errors.ts";

export type OutputAdaptation =
  | "audio"
  | "candidate_index"
  | "citation"
  | "final_snapshot"
  | "generated_file"
  | "image"
  | "late_error"
  | "logprobs"
  | "missing_end"
  | "reasoning"
  | "refusal"
  | "repaired_event"
  | "text"
  | "tool_arguments"
  | "tool_identity"
  | "tool_index"
  | "trailing_event"
  | "unknown_content"
  | "unreadable_event";

export type Adaptations = Set<OutputAdaptation>;

export function assertReadableAnswer(adaptations: Adaptations): void {
  if (adaptations.has("unknown_content"))
    throw new ModelError(502, "conversion_loss", "The answer has no content the client can read");
}
