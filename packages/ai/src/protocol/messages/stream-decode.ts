import { readFinish } from "../ir/finish.ts";
import {
  isCodeExecutionCall,
  isCodeExecutionResult,
  isServerToolBlock,
  MessagesCodeRuns,
} from "./code-execution.ts";
import { messagesFinishes } from "./finish.ts";
import type { StreamDecoder, StreamDecoderContext, StreamNonTextOutput } from "../ir/stream.ts";
import { type Completion } from "../ir/response.ts";
import { messagesTextCitations } from "./search.ts";
import { characterCount, readSearchQuery, type UrlCitation } from "../shared/citations.ts";
import { createTextFields, observePlaintext } from "../usage/plaintext.ts";
import { parseCallArguments } from "../shared/output-parts.ts";
import { readMessagesText, readUnknownText } from "../wire/conversation-text.ts";
import { stringifyExact } from "../wire/json.ts";
import { ModelError, optionalObject, text } from "../../values/errors.ts";

const maxBlockIndex = 1_000_000;

function readBlockIndex(value: unknown): number {
  const index = Number(value ?? 0);
  return Number.isSafeInteger(index) && index >= 0 ? index : 0;
}

export function createMessagesStreamDecoder({
  sink,
  observed,
  maxAggregate,
  adaptations,
}: StreamDecoderContext): StreamDecoder {
  const convert = sink !== undefined;
  const fields = createTextFields();
  const citations: UrlCitation[] = [];
  const textBlocks = new Map<number, { start: number; sources: unknown[] }>();
  const searches = new Map<number, { id: string; input: string }>();
  const codeCalls = new Map<number, { block: Record<string, unknown>; input: string }>();
  const runs = new MessagesCodeRuns();
  const hiddenBlocks = new Set<number>();
  let textCursor = 0;
  let retainedBytes = 0;
  const retain = (value: string) => {
    if ((retainedBytes += Buffer.byteLength(value)) > maxAggregate)
      throw new ModelError(502, "conversion_limit", "Server tool metadata exceeds limit");
  };
  const advance = (value: string) => {
    if (convert) textCursor += characterCount(value);
  };
  let toolInputs: Map<number, "complete" | "empty"> | undefined;
  return {
    citations: () => citations,
    decode(_event, body, type, _trackSourceContent, pushDelta) {
      let hasSourceText = false;
      let hasNamedTool = false;
      let nonTextOutput: StreamNonTextOutput | undefined;
      let addsThought = false;
      let finish: Completion["finish"] | undefined;
      const index = readBlockIndex(body.index);
      const pushUnknown = (part: Record<string, unknown>) => {
        const value = readUnknownText(part, adaptations);
        if (!value) return;
        hasSourceText = true;
        observePlaintext(observed, value);
        advance(value);
        pushDelta({ type: "text", index, text: value });
      };
      if (type === "content_block_start") {
        const block = optionalObject(body.content_block);
        const content = readMessagesText(block);
        if (convert && block.type === "text")
          textBlocks.set(index, {
            start: textCursor,
            sources: Array.isArray(block.citations) ? [...block.citations] : [],
          });
        if (block.type === "tool_use") {
          const toolName = text(block.name);
          if (!toolName.trim() && !convert) return { terminal: false, hasSourceText, addsThought };
          hasNamedTool = Boolean(toolName.trim());
          observePlaintext(observed, toolName);
          const input = optionalObject(block.input);
          const args = Object.keys(input).length ? stringifyExact(input) : "";
          if (args) observePlaintext(observed, args);
          (toolInputs ??= new Map()).set(index, args ? "complete" : "empty");
          pushDelta({
            type: "tool",
            index,
            text: args,
            id: text(block.id),
            name: toolName,
          });
        } else if (content?.value) {
          hasSourceText = content.type === "text";
          addsThought = content.type === "reasoning";
          const textField = fields.get(index);
          observePlaintext(observed, content.value, textField);
          if (hasSourceText) advance(content.value);
          pushDelta({ type: content.type, index, text: content.value, textField });
        } else if (block.type === "redacted_thinking") {
          const redacted = text(block.data);
          if (redacted) {
            if (!convert) (nonTextOutput ??= {}).other = true;
            pushDelta({ type: "reasoning", index, text: "", redacted });
          }
        } else if (!convert && block.type === "server_tool_use") {
          const input = optionalObject(block.input);
          if (Object.keys(input).length > 0) observePlaintext(observed, stringifyExact(input));
        } else if (convert && block.type === "server_tool_use" && block.name === "web_search") {
          const input = optionalObject(block.input);
          searches.set(index, {
            id: text(block.id),
            input: Object.keys(input).length ? stringifyExact(input) : "",
          });
        } else if (convert && isCodeExecutionCall(block)) {
          codeCalls.set(index, { block, input: "" });
        } else if (convert && isCodeExecutionResult(block)) {
          for (const code of runs.result(block)) pushDelta({ type: "code", index, text: "", code });
          const files = runs.files(block);
          if (files.length) pushDelta({ type: "files", index, text: "", files });
        } else if (convert && isServerToolBlock(block)) {
          hiddenBlocks.add(index);
        } else if (block.type !== "text" && block.type !== "thinking") {
          if (convert) {
            hiddenBlocks.add(index);
            pushUnknown(block);
          }
        }
      }
      if (type === "content_block_delta") {
        const delta = optionalObject(body.delta);
        const content = readMessagesText(delta, true);
        if (content) {
          const textField = fields.get(index);
          if (content.type === "text") hasSourceText = content.value.length > 0;
          else addsThought = content.value.length > 0;
          observePlaintext(observed, content.value, textField);
          if (content.type === "text") advance(content.value);
          pushDelta({ type: content.type, index, text: content.value, textField });
        } else if (delta.type === "signature_delta") {
          const signature = text(delta.signature);
          if (signature) pushDelta({ type: "reasoning", index, text: "", signature });
        } else if (delta.type === "citations_delta") {
          const block = textBlocks.get(index);
          if (block && optionalObject(delta.citation).type === "web_search_result_location") {
            retain(stringifyExact(delta.citation));
            block.sources.push(delta.citation);
          }
        } else if (delta.type === "input_json_delta" && codeCalls.has(index)) {
          const partial = text(delta.partial_json);
          retain(partial);
          codeCalls.get(index)!.input += partial;
        } else if (delta.type === "input_json_delta" && searches.has(index)) {
          const partial = text(delta.partial_json);
          retain(partial);
          searches.get(index)!.input += partial;
        } else if (!hiddenBlocks.has(index) && delta.type === "input_json_delta") {
          const dt = text(delta.partial_json);
          if (convert && dt && toolInputs?.get(index) === "complete")
            adaptations.add("tool_arguments");
          else {
            if (dt) toolInputs?.delete(index);
            observePlaintext(observed, dt, fields.get(index));
            pushDelta({ type: "tool", index, text: dt });
          }
        } else if (convert && delta.type !== "input_json_delta") pushUnknown(delta);
      }
      if (type === "content_block_stop") {
        fields.close(index);
        const block = textBlocks.get(index);
        if (block) {
          citations.push(
            ...messagesTextCitations(block.sources, block.start, textCursor - block.start),
          );
          textBlocks.delete(index);
        }
        const codeCall = codeCalls.get(index);
        if (codeCall) {
          codeCalls.delete(index);
          runs.call(codeCall.block, codeCall.input);
        }
        const search = searches.get(index);
        if (search) {
          searches.delete(index);
          pushDelta({
            type: "search",
            index,
            text: "",
            id: search.id,
            query: readSearchQuery(parseCallArguments(search.input)),
          });
        }
        const input = toolInputs?.get(index);
        toolInputs?.delete(index);
        if (input === "empty") {
          observePlaintext(observed, "{}");
          if (convert) pushDelta({ type: "tool", index, text: "{}" });
        }
      }
      if (type === "message_delta" && convert) {
        for (const [position, code] of runs.unanswered().entries())
          pushDelta({ type: "code", index: maxBlockIndex + position, text: "", code });
        finish = readFinish(
          optionalObject(body.delta).stop_reason,
          messagesFinishes,
          observed.chunks > 0,
        );
      }
      return {
        terminal: type === "message_stop",
        hasSourceText,
        hasNamedTool,
        ...(nonTextOutput && { nonTextOutput }),
        addsThought,
        finish,
        ignoreOutputUsage: type === "message_start",
        usageDelta: type === "message_delta",
        ...(type === "content_block_stop"
          ? { closedBlock: readBlockIndex(body.index ?? body.output_index) }
          : {}),
      };
    },
  };
}
