import { finishVocabulary, type Finish } from "../ir/finish.ts";

export const chatFinishes = finishVocabulary(
  {
    stop: ["stop", "eos", "eos_token", "stop_sequence", "end_turn"],
    length: ["length", "max_tokens", "model_length"],
    tool_calls: ["tool_calls", "function_call"],
    content_filter: ["content_filter", "sensitive", "content_filtered"],
  },
  ["error", "network_error", "insufficient_system_resource"],
);

export function chatFinishReason(finish: Finish, legacy: boolean): string {
  return legacy && finish === "tool_calls" ? "function_call" : finish;
}
