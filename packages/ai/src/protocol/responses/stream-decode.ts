import { readInterpreterCall } from "./code-interpreter.ts";
import { responsesIncompleteFinish } from "./finish.ts";
import { ModelError, providerObject as object, optionalObject, text } from "../../values/errors.ts";
import { isExtendedClientToolCall } from "./tools.ts";
import { ResponsesStreamContent } from "./stream-content.ts";
import {
  readResponsesToolFrame,
  responsesStreamError,
  ResponsesToolArguments,
  type ResponsesToolFrame,
} from "./stream-tools.ts";
import { isResponsesTerminalEvent } from "../wire/finish.ts";
import { observePlaintext } from "../usage/plaintext.ts";
import { readSearchQuery } from "../shared/citations.ts";
import type { StreamDecoder, StreamDecoderContext } from "../ir/stream.ts";

export function createResponsesStreamDecoder({
  observed,
  sink,
  toolNames,
  maxAggregate,
  thinkingDisplay,
}: StreamDecoderContext): StreamDecoder {
  const convert = sink !== undefined;
  let content: ResponsesStreamContent | undefined;
  let toolArguments: ResponsesToolArguments | undefined;
  let namedCustomTool = false;
  const hostedCalls = new Set<number>();
  return {
    providerError: (rawType, body) =>
      responsesStreamError(rawType, body, isResponsesTerminalEvent(rawType)),
    citations: () => (convert ? content?.citations() : undefined),
    decode(_event, body, rawType, _trackSourceContent, pushDelta) {
      const responsesTerminal = isResponsesTerminalEvent(rawType);
      let hasSourceText = false;
      let hasNamedTool = false;
      let hasClientToolCall =
        rawType === "response.custom_tool_call_input.delta" &&
        (namedCustomTool || (typeof body.item_id === "string" && body.item_id.trim().length > 0)) &&
        typeof body.delta === "string" &&
        body.delta.length > 0;
      let addsThought = false;
      let truncatedTools: number[] | undefined;
      const index = Number(body.output_index ?? 0);
      const lanes = (content ??= new ResponsesStreamContent(
        maxAggregate,
        convert,
        observed,
        thinkingDisplay,
      ));
      const observeContent: Parameters<ResponsesStreamContent["consume"]>[3] = (
        delta,
        part,
        kind,
        render = true,
      ) => {
        if (delta.type === "reasoning") addsThought = true;
        else hasSourceText = true;
        observePlaintext(observed, delta.text);
        if (render) pushDelta(delta);
      };
      const observeTool = (
        outputIndex: number,
        frame: ResponsesToolFrame,
        terminalSnapshot = false,
      ) => {
        const argumentsByIndex = (toolArguments ??= new ResponsesToolArguments(maxAggregate));
        const tool = sink?.tool(outputIndex);
        const { addition, full, startsTool, alreadyClosed } = argumentsByIndex.observe(
          outputIndex,
          frame,
          convert,
        );
        if (frame.kind === "close" && frame.incomplete) (truncatedTools ??= []).push(outputIndex);
        if (
          tool &&
          frame.kind === "close" &&
          ((frame.id && frame.id !== tool.id) ||
            (frame.name && (toolNames?.get(frame.name) ?? frame.name) !== tool.name) ||
            (alreadyClosed && frame.arguments !== tool.args) ||
            (terminalSnapshot && !frame.arguments.startsWith(tool.args)))
        )
          throw new ModelError(502, "conversion_loss", "Responses tool changed after streaming");
        hasNamedTool ||= Boolean(frame.name?.trim());
        if (startsTool) observePlaintext(observed, frame.name ?? "");
        observePlaintext(observed, addition);
        if (startsTool || (tool && addition)) {
          pushDelta({
            type: "tool",
            index: outputIndex,
            text: tool ? addition : full,
            ...(!tool && frame.id !== undefined ? { id: frame.id } : {}),
            ...(!tool && frame.name !== undefined ? { name: frame.name } : {}),
          });
        }
      };
      const observeItem = (outputIndex: number, item: Record<string, unknown>) => {
        if (item.type === "message") lanes.message(item, outputIndex, observeContent);
        else if (item.type === "reasoning")
          lanes.reasoningSnapshot(outputIndex, item, observeContent);
        else if (convert && item.type === "web_search_call") {
          if (rawType === "response.output_item.added" || hostedCalls.has(outputIndex)) return;
          hostedCalls.add(outputIndex);
          pushDelta({
            type: "search",
            index: outputIndex,
            text: "",
            id: text(item.id),
            query: readSearchQuery(item.action),
          });
        } else if (convert && item.type === "code_interpreter_call") {
          if (rawType === "response.output_item.added" || hostedCalls.has(outputIndex)) return;
          hostedCalls.add(outputIndex);
          pushDelta({
            type: "code",
            index: outputIndex,
            text: "",
            code: readInterpreterCall(item),
          });
        } else {
          if (isExtendedClientToolCall(item)) {
            hasClientToolCall = true;
            namedCustomTool ||= item.type === "custom_tool_call";
          }
          if (convert)
            throw new ModelError(502, "conversion_loss", "Unsupported Responses output item");
        }
      };
      lanes.consume(rawType, body, index, observeContent);
      const toolFrame = readResponsesToolFrame(rawType, body);
      if (toolFrame) observeTool(index, toolFrame);
      else if (
        rawType === "response.output_item.done" &&
        body.item === undefined &&
        sink?.tool(index)
      ) {
        toolArguments?.close(index);
      } else if (
        rawType === "response.output_item.added" ||
        (rawType === "response.output_item.done" && body.item !== undefined)
      ) {
        observeItem(index, object(body.item));
      }
      if (responsesTerminal) {
        const { output: items } = optionalObject(body.response);
        if (items !== undefined && !Array.isArray(items))
          throw new ModelError(502, "invalid_upstream", "Invalid Responses output array");
        if (items) {
          lanes.assertSnapshotIncludes(items);
          toolArguments?.assertSnapshotIncludes(items);
        }
        items?.forEach((raw, outputIndex) => {
          const item = object(raw);
          const frame = readResponsesToolFrame("response.output_item.done", { item });
          if (!frame) observeItem(outputIndex, item);
          else {
            if (!frame.name || typeof item.arguments !== "string")
              throw new ModelError(502, "invalid_upstream", "Invalid Responses function call");
            observeTool(outputIndex, frame, true);
          }
        });
      }
      const files = responsesTerminal ? lanes.generatedFiles() : [];
      if (files.length)
        pushDelta({ type: "files", index: Number.MAX_SAFE_INTEGER, text: "", files });
      if (responsesTerminal && convert && toolArguments?.hasToolWithoutIdentity())
        throw new ModelError(
          502,
          "conversion_loss",
          "Responses tool arguments are missing their tool call",
        );
      return {
        terminal: responsesTerminal,
        ...(hasClientToolCall && { nonTextOutput: { other: true as const } }),
        hasSourceText,
        hasNamedTool,
        addsThought,
        finish: rawType === "response.incomplete" ? responsesIncompleteFinish(body) : undefined,
        ...(truncatedTools ? { truncatedTools } : {}),
        ...(rawType === "response.output_item.done"
          ? { closedBlock: Number(body.index ?? body.output_index ?? 0) }
          : {}),
      };
    },
  };
}
