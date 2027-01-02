import { readInterpreterCall } from "./code-interpreter.ts";
import { responsesIncompleteFinish } from "./finish.ts";
import { ModelError, optionalObject, text } from "../../values/errors.ts";
import { isExtendedClientToolCall } from "./tools.ts";
import { readIndex, ResponsesStreamContent } from "./stream-content.ts";
import {
  readResponsesToolFrame,
  responsesStreamError,
  ResponsesToolArguments,
  type ResponsesToolFrame,
} from "./stream-tools.ts";
import { isResponsesTerminalEvent } from "../wire/finish.ts";
import { readUnknownText } from "../wire/conversation-text.ts";
import { createTextFields, observePlaintext } from "../usage/plaintext.ts";
import { readSearchQuery } from "../shared/citations.ts";
import type { StreamDecoder, StreamDecoderContext, StreamDelta } from "../ir/stream.ts";

function endsIncomplete(type: string, body: Record<string, unknown>): boolean {
  if (type !== "response.completed") return type === "response.incomplete";
  const { status } = optionalObject(body.response);
  const normalized = typeof status === "string" ? status.trim().toLowerCase() : undefined;
  return status !== undefined && normalized !== "completed";
}

const noopPushDelta = () => {};

export function createResponsesStreamDecoder({
  observed,
  sink,
  toolNames,
  maxAggregate,
  thinkingDisplay,
  adaptations,
}: StreamDecoderContext): StreamDecoder {
  const convert = sink !== undefined;
  const fields = createTextFields(2 * 4_096 + Math.floor(maxAggregate / 32));
  let content: ResponsesStreamContent | undefined;
  let toolArguments: ResponsesToolArguments | undefined;
  let namedCustomTool = false;
  const hostedCalls = new Set<number>();

  let frameRawType = "";
  let framePushDelta: (delta: StreamDelta) => void = noopPushDelta;
  let frameHasSourceText = false;
  let frameHasNamedTool = false;
  let frameHasClientToolCall = false;
  let frameAddsThought = false;
  let frameTruncatedTools: number[] | undefined;

  const observeContent: Parameters<ResponsesStreamContent["consume"]>[3] = (
    delta,
    part,
    kind,
    render = true,
  ) => {
    if (delta.type === "reasoning") frameAddsThought = true;
    else frameHasSourceText = true;
    const textField = fields.get(`${kind ?? delta.type}:${delta.index}:${part}`);
    observePlaintext(observed, delta.text, textField);
    if (render) framePushDelta({ ...delta, textField });
  };

  const observeTool = (
    reportedIndex: number,
    frame: ResponsesToolFrame,
    terminalSnapshot = false,
  ) => {
    toolArguments ??= new ResponsesToolArguments(maxAggregate, adaptations, convert);
    const {
      index: outputIndex,
      id,
      addition,
      initial,
      startsTool,
      conflict,
    } = toolArguments.observe(reportedIndex, frame, terminalSnapshot);
    const tool = sink?.tool(outputIndex);
    if (frame.kind === "close" && frame.incomplete) (frameTruncatedTools ??= []).push(outputIndex);
    if (
      tool &&
      frame.kind === "close" &&
      ((frame.id && tool.id && frame.id !== tool.id) ||
        (frame.name && (toolNames?.get(frame.name) ?? frame.name) !== tool.name) ||
        conflict)
    )
      adaptations.add("tool_identity");
    frameHasNamedTool ||= Boolean(frame.name?.trim());
    if (startsTool) observePlaintext(observed, frame.name ?? "");
    if (addition) observePlaintext(observed, addition, fields.get(outputIndex));
    const bindId = !tool?.id && id;
    if (startsTool || (tool && (addition || bindId))) {
      framePushDelta({
        type: "tool",
        index: outputIndex,
        text: tool ? addition : initial,
        ...(bindId ? { id } : {}),
        ...(!tool && frame.name !== undefined ? { name: frame.name } : {}),
      });
    }
    return outputIndex;
  };

  const observeItem = (outputIndex: number, item: Record<string, unknown>) => {
    const lanes = content!;
    if (item.type === "message") lanes.message(item, outputIndex, observeContent);
    else if (item.type === "reasoning") lanes.reasoningSnapshot(outputIndex, item, observeContent);
    else if (convert && item.type === "web_search_call") {
      if (frameRawType === "response.output_item.added" || hostedCalls.has(outputIndex)) return;
      hostedCalls.add(outputIndex);
      framePushDelta({
        type: "search",
        index: outputIndex,
        text: "",
        id: text(item.id),
        query: readSearchQuery(item.action),
      });
    } else if (convert && item.type === "code_interpreter_call") {
      if (frameRawType === "response.output_item.added" || hostedCalls.has(outputIndex)) return;
      hostedCalls.add(outputIndex);
      framePushDelta({
        type: "code",
        index: outputIndex,
        text: "",
        code: readInterpreterCall(item),
      });
    } else {
      if (isExtendedClientToolCall(item)) {
        frameHasClientToolCall = true;
        namedCustomTool ||= item.type === "custom_tool_call";
      }
      const value = convert ? readUnknownText(item, adaptations) : "";
      if (value) observeContent({ type: "text", index: outputIndex, text: value }, 0);
    }
  };

  return {
    providerError: (rawType, body) =>
      isResponsesTerminalEvent(rawType) && observed.chunks > 0
        ? undefined
        : responsesStreamError(body),
    citations: () => (convert ? content?.citations() : undefined),
    decode(_event, body, rawType, _trackSourceContent, pushDelta) {
      const responsesTerminal = isResponsesTerminalEvent(rawType);
      frameRawType = rawType;
      framePushDelta = pushDelta;
      frameHasSourceText = false;
      frameHasNamedTool = false;
      frameHasClientToolCall =
        rawType === "response.custom_tool_call_input.delta" &&
        (namedCustomTool || (typeof body.item_id === "string" && body.item_id.trim().length > 0)) &&
        typeof body.delta === "string" &&
        body.delta.length > 0;
      frameAddsThought = false;
      frameTruncatedTools = undefined;
      const index = readIndex(body.output_index);
      const lanes = (content ??= new ResponsesStreamContent(
        maxAggregate,
        convert,
        adaptations,
        thinkingDisplay,
      ));
      lanes.consume(rawType, body, index, observeContent);
      const toolFrame = readResponsesToolFrame(rawType, body);
      let closedBlock: number | undefined;
      if (toolFrame) {
        const slot = observeTool(index, toolFrame);
        if (toolFrame.kind === "close") closedBlock = slot;
      } else if (rawType === "response.output_item.done" && body.item === undefined) {
        closedBlock = toolArguments?.closeMarker(readIndex(body.output_index ?? body.index), body);
      } else if (
        rawType === "response.output_item.added" ||
        (rawType === "response.output_item.done" && body.item !== undefined)
      ) {
        observeItem(index, optionalObject(body.item));
      }
      if (responsesTerminal) {
        const { output } = optionalObject(body.response);
        const items: unknown[] = Array.isArray(output) ? output : [];
        toolArguments?.reserveFinal(items);
        for (let outputIndex = 0; outputIndex < items.length; outputIndex++) {
          const item = optionalObject(items[outputIndex]);
          const frame = readResponsesToolFrame("response.output_item.done", { item });
          if (!frame && item.type === "message")
            lanes.finalMessage(item, outputIndex, observeContent);
          else if (!frame && item.type === "reasoning")
            lanes.finalReasoning(item, outputIndex, observeContent);
          else if (!frame) observeItem(outputIndex, item);
          else observeTool(outputIndex, frame, true);
        }
      }
      const files = responsesTerminal ? lanes.generatedFiles() : [];
      if (files.length)
        pushDelta({ type: "files", index: Number.MAX_SAFE_INTEGER, text: "", files });
      if (responsesTerminal && convert && toolArguments?.hasToolWithoutIdentity()) {
        if (!observed.chunks)
          throw new ModelError(
            502,
            "conversion_loss",
            "Responses tool arguments are missing their tool call",
          );
        adaptations.add("tool_identity");
      }
      framePushDelta = noopPushDelta;
      return {
        terminal: responsesTerminal,
        ...(frameHasClientToolCall && { nonTextOutput: { other: true as const } }),
        hasSourceText: frameHasSourceText,
        hasNamedTool: frameHasNamedTool,
        addsThought: frameAddsThought,
        finish: endsIncomplete(rawType, body) ? responsesIncompleteFinish(body) : undefined,
        ...(frameTruncatedTools ? { truncatedTools: frameTruncatedTools } : {}),
        ...(closedBlock !== undefined && { closedBlock }),
      };
    },
  };
}
