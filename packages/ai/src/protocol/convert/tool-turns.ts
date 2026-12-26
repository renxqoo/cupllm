import type { Loss } from "../ir/loss.ts";
import type { Message, Part } from "../ir/request.ts";
import { resultText } from "../shared/media.ts";

type Call = Extract<Part, { type: "call" }>;
type Result = Extract<Part, { type: "result" }>;

const missingResult = "[No result was recorded for this tool call.]";

function answersEveryCall(messages: readonly Message[]): boolean {
  const open = new Set<string>();
  let answering = false;
  for (const { role, parts } of messages) {
    if (role === "assistant") {
      if (parts.every((part) => part.type === "reasoning")) continue;
      if (answering && open.size) return false;
      answering = false;
      for (const part of parts) if (part.type === "call") open.add(part.id);
      continue;
    }
    answering = true;
    for (const part of parts) {
      const answers = part.type === "result" && Boolean(part.id);
      if (answers ? !open.delete(part.id) : open.size) return false;
    }
  }
  return open.size === 0;
}

function findResult(
  { id }: Call,
  messages: readonly Message[],
  consumed: ReadonlySet<Part>,
): Result | undefined {
  for (const { parts } of messages)
    for (const part of parts) {
      if (part.type === "call" && part.id === id) return undefined;
      if (part.type === "result" && part.id === id && !consumed.has(part)) return part;
    }
}

function orphanAsParts(result: Result): Part[] {
  const text = `[Result of an earlier tool call${result.name ? ` to ${result.name}` : ""}]`;
  return result.blocks
    ? [{ type: "text", text }, ...result.blocks]
    : [{ type: "text", text: `${text}\n${resultText(result.content)}` }];
}

export function answerToolCalls(messages: Message[], loss: Loss): Message[] {
  if (answersEveryCall(messages)) return messages;
  const strictField = "tool_calls.result_order";
  const consumed = new Set<Part>();
  const answered: Message[] = [];
  let calls: Call[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role !== "assistant") {
      const parts = message.parts.flatMap((part) => {
        if (part.type !== "result" || !part.id) return [part];
        if (consumed.has(part)) return [];
        loss.lossy("tool_result.without_call", strictField);
        return orphanAsParts(part);
      });
      if (parts.length) answered.push({ ...message, parts });
      continue;
    }
    answered.push(message);
    calls.push(...message.parts.filter((part) => part.type === "call"));
    const rest = messages.slice(index + 1);
    if (!calls.length || rest[0]?.role === "assistant") continue;
    const adjacent = new Set<Part>();
    adjacentResults: for (const next of rest) {
      if (next.role !== "user") break;
      for (const part of next.parts) {
        if (part.type !== "result") break adjacentResults;
        adjacent.add(part);
      }
    }
    let moved = false;
    const results = calls.map((call): Result => {
      const found = findResult(call, rest, consumed);
      if (found) {
        consumed.add(found);
        if (!adjacent.has(found)) moved = true;
        return found;
      }
      loss.lossy("tool_calls.missing_result", strictField);
      return { type: "result", id: call.id, name: call.name, content: missingResult };
    });
    if (moved) loss.lossy(strictField);
    answered.push({ role: "user", parts: results });
    calls = [];
  }
  return answered;
}
