import { optionalObject, text } from "../../values/errors.ts";
import { readFinish } from "../ir/finish.ts";
import type { Adaptations } from "../ir/adaptations.ts";
import type { ResponseCodec } from "../ir/response.ts";
import { characterCount, readSearchQuery } from "../shared/citations.ts";
import {
  collectCitations,
  omitMedia,
  OutputParts,
  parseCallArguments,
  withoutBrokenCalls,
  withoutRefusals,
} from "../shared/output-parts.ts";
import { encodeThinkingBlock } from "../shared/thinking.ts";
import { publicUsage } from "../usage/public.ts";
import { readResponseText, readUnknownText } from "../wire/conversation-text.ts";
import { trackExactChild } from "../wire/json.ts";
import {
  isCodeExecutionCall,
  isCodeExecutionResult,
  isServerToolBlock,
  messagesCodeBlocks,
  MessagesCodeRuns,
  messagesFileBlocks,
} from "./code-execution.ts";
import { messagesFinishes, messagesStopReason } from "./finish.ts";
import { messagesSearchCall, messagesSearchResult, messagesTextCitations } from "./search.ts";

function readBlock(
  block: Record<string, unknown>,
  output: OutputParts,
  runs: MessagesCodeRuns,
  adaptations: Adaptations,
): void {
  if (isCodeExecutionCall(block)) return runs.call(block, undefined);
  if (isCodeExecutionResult(block)) {
    for (const run of runs.result(block)) output.parts.push({ type: "code", ...run });
    const files = runs.files(block);
    if (files.length) output.parts.push({ type: "files", files });
    return;
  }
  switch (block.type) {
    case "text": {
      const { citations } = block;
      const content = readResponseText(block.text, adaptations);
      output.text(
        content,
        Array.isArray(citations) && citations.length
          ? messagesTextCitations(citations, 0, characterCount(content))
          : undefined,
      );
      return;
    }
    case "thinking":
      output.reasoning(block.thinking, block.signature);
      return;
    case "redacted_thinking": {
      const redacted = text(block.data);
      if (redacted) output.parts.push({ type: "reasoning", text: "", redacted });
      return;
    }
    case "tool_use":
      output.call(block.id, block.name, block.input);
      return;
    case "server_tool_use":
      if (block.name === "web_search") {
        const query = readSearchQuery(block.input);
        output.parts.push({ type: "search", id: text(block.id), query });
        return;
      }
  }
  if (isServerToolBlock(block)) return;
  output.text(readUnknownText(block, adaptations));
}

export const messagesResponseCodec: ResponseCodec = {
  decode(body, blocks, { thinkingDisplay, adaptations }) {
    const output = new OutputParts(adaptations, thinkingDisplay);
    const runs = new MessagesCodeRuns();
    for (const block of blocks) readBlock(optionalObject(block), output, runs, adaptations);
    for (const run of runs.unanswered()) output.parts.push({ type: "code", ...run });
    const { parts } = output;
    return { parts, finish: readFinish(body.stop_reason, messagesFinishes, parts.length > 0) };
  },
  encode(completion, { model, adaptations }) {
    const { id, parts, finish, usage } = withoutBrokenCalls(
      withoutRefusals(completion),
      adaptations,
    );
    const media = parts.filter(({ type }) => type === "image" || type === "audio").length;
    const citations = collectCitations(parts);
    const lastSearch = parts.findLast((part) => part.type === "search");
    const content: Record<string, unknown>[] = [];
    const exactInputs: object[] = [];
    if (citations.length && !lastSearch) {
      const search = messagesSearchCall(id, "");
      content.push(search, messagesSearchResult(search.id, citations));
    }
    for (const part of parts)
      switch (part.type) {
        case "search": {
          const search = messagesSearchCall(part.id, part.query);
          const found = part === lastSearch ? citations : [];
          content.push(search, messagesSearchResult(search.id, found));
          break;
        }
        case "call": {
          const input = parseCallArguments(part.arguments) ?? {};
          exactInputs.push(input);
          content.push({ type: "tool_use", id: part.id, name: part.name, input });
          break;
        }
        case "reasoning":
          content.push(encodeThinkingBlock(part));
          break;
        case "files":
          content.push(...messagesFileBlocks(part.files));
          break;
        case "code":
          content.push(...messagesCodeBlocks(part));
          break;
        case "image":
        case "audio":
          omitMedia(part.type, parts.length > media, adaptations);
          break;
        default:
          content.push({ type: "text", text: part.text });
      }
    const body = {
      id,
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: messagesStopReason(finish),
      stop_sequence: null,
      ...(usage ? { usage: publicUsage(usage, "messages") } : {}),
    };
    for (const input of exactInputs) trackExactChild(body, input);
    return body;
  },
};
