import { finishVocabulary, type Finish } from "../ir/finish.ts";

export const messagesFinishes = finishVocabulary({
  stop: ["end_turn", "stop_sequence", "pause_turn"],
  length: ["max_tokens", "model_context_window_exceeded"],
  tool_calls: ["tool_use"],
  content_filter: ["refusal"],
});

const stopReasons: Readonly<Record<Finish, string>> = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  content_filter: "refusal",
};

export function messagesStopReason(finish: Finish): string {
  return stopReasons[finish];
}
