import { ModelError } from "../../values/errors.ts";
import type { Finish } from "../ir/finish.ts";
import type { CodeRun, GeneratedFile } from "../ir/output-details.ts";
import type { OutputPart } from "../ir/response.ts";
import type { StreamDelta, StreamWriter, StreamWriterContext } from "../ir/stream.ts";
import { characterCount, offsetCitation, type UrlCitation } from "../shared/citations.ts";
import { encodeOpenAILogprobs } from "../shared/logprobs.ts";
import {
  StreamBlocks,
  type ContentBlock,
  type StreamBlock,
  type ToolBlock,
} from "../shared/stream-blocks.ts";
import { trackExactChild } from "../wire/json.ts";
import { encodeSSE } from "../wire/sse.ts";
import { fileCitation, imageCall, interpreterCall } from "./code-interpreter.ts";
import { responsesOutcome } from "./finish.ts";
import { responsesResponseCodec, unsupportedAudio } from "./response.ts";
import { responsesToolItem } from "./tools.ts";

type JsonObject = Record<string, unknown>;
type Seal = Pick<StreamDelta, "signature" | "redacted">;
type OutputBlock = ContentBlock & { seal?: Seal; search?: { id: string; query: string } } & Pick<
    StreamDelta,
    "code" | "image" | "logprobs"
  >;

export function createResponsesStreamWriter(ctx: StreamWriterContext): StreamWriter {
  const { id, model, created, output, responsesToolBindings: bindings } = ctx;
  const defersTools = ctx.delivery === "interleaved";
  const blocks = new StreamBlocks(ctx, { positional: !defersTools, defersTools });
  const written: (OutputBlock | ToolBlock)[] = [];
  const files: GeneratedFile[] = [];
  let sequence = 0;

  const event = (type: string, body: JsonObject) => {
    const frame = { type, sequence_number: sequence++, ...body };
    const payload = body.item ?? body.response;
    if (bindings && payload && typeof payload === "object") trackExactChild(frame, payload);
    return encodeSSE(frame, type);
  };
  const added = (index: number, item: unknown) =>
    event("response.output_item.added", { output_index: index, item });
  const toolItem = (
    { index, tool }: ToolBlock,
    status: "in_progress" | "completed" | "incomplete",
  ) => responsesToolItem(tool.name, tool.id, tool.args, index, bindings, status);

  const writeTool = (delta: StreamDelta) => {
    const { block, first } = blocks.openTool(delta);
    if (defersTools) return [];
    const item = toolItem(block, "in_progress");
    const chunks: Uint8Array[] = [];
    if (first) {
      written.push(block);
      chunks.push(added(block.index, item));
    }
    if (item.type === "function_call" && delta.text)
      chunks.push(
        event("response.function_call_arguments.delta", {
          output_index: block.index,
          item_id: `fc_${block.index}`,
          delta: delta.text,
        }),
      );
    if (chunks.length) output.toolDelta(block.tool, delta.name, delta.text);
    return chunks;
  };

  const openItem = (delta: StreamDelta, index: number, sealed: boolean) => {
    if (delta.type === "search")
      return [
        added(index, {
          id: `ws_${index}`,
          type: "web_search_call",
          status: "in_progress",
          action: { type: "search", query: delta.query ?? "" },
        }),
      ];
    if (delta.code) return [added(index, interpreterCall(delta.code, index, "in_progress"))];
    if (delta.image) return [added(index, imageCall(undefined, index))];
    if (delta.type === "reasoning") {
      const item_id = `rs_${index}`;
      const item = { id: item_id, type: "reasoning", summary: [], status: "in_progress" };
      const part = { type: "summary_text", text: "" };
      const position = { output_index: index, item_id, summary_index: 0 };
      return [
        added(index, item),
        ...(sealed ? [] : [event("response.reasoning_summary_part.added", { ...position, part })]),
      ];
    }
    const item_id = `msg_${index}`;
    return [
      added(index, {
        id: item_id,
        type: "message",
        role: "assistant",
        content: [],
        status: "in_progress",
      }),
      event("response.content_part.added", {
        output_index: index,
        item_id,
        content_index: 0,
        part:
          delta.type === "refusal"
            ? { type: "refusal", refusal: "" }
            : { type: "output_text", text: "", annotations: [] },
      }),
    ];
  };

  const contentDelta = (delta: StreamDelta, index: number) => {
    if (delta.type === "reasoning")
      return event("response.reasoning_summary_text.delta", {
        output_index: index,
        item_id: `rs_${index}`,
        summary_index: 0,
        delta: delta.text,
      });
    const type = delta.type === "refusal" ? "response.refusal.delta" : "response.output_text.delta";
    return event(type, {
      output_index: index,
      item_id: `msg_${index}`,
      content_index: 0,
      delta: delta.text,
      ...(delta.logprobs ? { logprobs: encodeOpenAILogprobs(delta.logprobs) } : {}),
    });
  };

  const codeEvents = ({ code }: CodeRun, index: number) => {
    const position = { output_index: index, item_id: `ci_${index}` };
    return [
      event("response.code_interpreter_call_code.delta", { ...position, delta: code }),
      event("response.code_interpreter_call_code.done", { ...position, code }),
      event("response.code_interpreter_call.completed", position),
    ];
  };

  const writeContent = (delta: StreamDelta) => {
    if (delta.files) {
      for (const file of delta.files) output.retain(Buffer.byteLength(JSON.stringify(file)));
      files.push(...delta.files);
      return [];
    }
    const opened = blocks.openContent(delta);
    const block: OutputBlock = opened.block;
    const seal = delta.signature ?? delta.redacted;
    const chunks: Uint8Array[] = [];
    if (opened.first) {
      written.push(block);
      chunks.push(...openItem(delta, block.index, seal !== undefined));
    }
    if (delta.type === "search") {
      block.search = { id: delta.id ?? String(block.index), query: delta.query ?? "" };
      return chunks;
    }
    const { code, image, logprobs } = delta;
    if (delta.audio) throw unsupportedAudio();
    if (code) {
      output.retain(Buffer.byteLength(code.code) + Buffer.byteLength(code.output ?? ""));
      block.code = code;
      return [...chunks, ...codeEvents(code, block.index)];
    }
    if (image) {
      if (!output.retainDetail(image.data.length))
        throw new ModelError(502, "conversion_limit", "Generated images exceed limit");
      block.image = image;
      return [
        ...chunks,
        event("response.image_generation_call.completed", {
          output_index: block.index,
          item_id: `ig_${block.index}`,
        }),
      ];
    }
    if (logprobs && output.retainDetail(JSON.stringify(logprobs).length))
      (block.logprobs ??= []).push(...logprobs);
    if (seal) {
      output.retain(Buffer.byteLength(seal));
      block.seal = delta.signature ? { signature: seal } : { redacted: seal };
      return chunks;
    }
    output.retain(Buffer.byteLength(delta.text));
    block.text += delta.text;
    if (delta.type === "reasoning") output.reasoning(delta.text);
    else output.text(delta.text);
    chunks.push(contentDelta(delta, block.index));
    return chunks;
  };

  const finishTool = (block: ToolBlock, finish: Finish): Uint8Array[] => {
    const { index, tool } = block;
    const chunks: Uint8Array[] = [];
    if (defersTools) {
      output.tool(tool);
      chunks.push(added(index, toolItem(block, "in_progress")));
    }
    const item = toolItem(block, responsesOutcome(finish).status);
    if (item.type === "tool_search_call") return chunks;
    const custom = item.type === "custom_tool_call";
    const content = custom ? item.input : item.arguments;
    const type = custom ? "response.custom_tool_call_input" : "response.function_call_arguments";
    const position = { output_index: index, item_id: item.id };
    if (content && (defersTools || custom))
      chunks.push(event(`${type}.delta`, { ...position, delta: content }));
    chunks.push(
      event(`${type}.done`, {
        ...position,
        ...(custom ? { input: content } : { name: item.name, arguments: content }),
      }),
    );
    return chunks;
  };

  const finishReasoning = ({ index, text }: StreamBlock) => {
    if (!text) return [];
    const position = { output_index: index, item_id: `rs_${index}`, summary_index: 0 };
    return [
      event("response.reasoning_summary_text.done", { ...position, text }),
      event("response.reasoning_summary_part.done", {
        ...position,
        part: { type: "summary_text", text },
      }),
    ];
  };

  const finishMessage = (
    { index, type, text, logprobs }: OutputBlock,
    annotations: readonly object[],
  ) => {
    const locator = { output_index: index, item_id: `msg_${index}`, content_index: 0 };
    if (type === "refusal")
      return [
        event("response.refusal.done", { ...locator, refusal: text }),
        event("response.content_part.done", {
          ...locator,
          part: { type: "refusal", refusal: text },
        }),
      ];
    const details = logprobs ? { logprobs: encodeOpenAILogprobs(logprobs) } : {};
    return [
      ...annotations.map((annotation, annotation_index) =>
        event("response.output_text.annotation.added", {
          ...locator,
          annotation_index,
          annotation,
        }),
      ),
      event("response.output_text.done", { ...locator, text, ...details }),
      event("response.content_part.done", {
        ...locator,
        part: { type: "output_text", text, annotations, ...details },
      }),
    ];
  };

  const annotationsByBlock = (citations: readonly UrlCitation[]) => {
    const annotations = new Map<StreamBlock, UrlCitation[]>();
    if (!citations.length) return annotations;
    const texts = written.filter(({ type }) => type === "text");
    if (!texts.length)
      throw new ModelError(502, "invalid_upstream", "Chat citations require output text");
    let start = 0;
    for (const block of texts) {
      const end = start + characterCount(block.text);
      annotations.set(
        block,
        citations
          .filter((citation) => citation.start_index >= start && citation.end_index <= end)
          .map((citation) => offsetCitation(citation, -start, end)),
      );
      start = end;
    }
    if (citations.some((citation) => citation.end_index > start))
      throw new ModelError(502, "invalid_upstream", "URL citation exceeds the associated text");
    return annotations;
  };

  return {
    start: () => [
      event("response.created", {
        response: {
          id,
          object: "response",
          created_at: created,
          model,
          status: "in_progress",
          error: null,
          incomplete_details: null,
          output: [],
          metadata: {},
        },
      }),
    ],
    tool: (index) => blocks.tool(index),
    write: (delta) => (delta.type === "tool" ? writeTool(delta) : writeContent(delta)),
    complete(finish, usage, citations) {
      if (defersTools) written.push(...blocks.placeDeferredTools());
      const chunks: Uint8Array[] = [];
      if (files.length && !written.some(({ type }) => type === "text")) {
        const empty: StreamDelta = { type: "text", index: -1, text: "" };
        const { block } = blocks.openContent(empty);
        written.push(block);
        chunks.push(...openItem(empty, block.index, false));
      }
      const annotations = annotationsByBlock(citations);
      const fileMessage = written.findLast(({ type }) => type === "text");
      const parts: OutputPart[] = [];
      for (const block of written) {
        if (block.tool) {
          const { id: callId, name, args } = block.tool;
          parts.push({ type: "call", id: callId, name, arguments: args });
          chunks.push(...finishTool(block, finish));
          continue;
        }
        const { type, text, seal, search, code, image, logprobs } = block;
        if (code) parts.push({ type: "code", ...code });
        else if (image) parts.push({ type: "image", ...image });
        else if (search) parts.push({ type: "search", ...search });
        else if (type === "reasoning") {
          parts.push({ type, text, ...seal });
          chunks.push(...finishReasoning(block));
        } else {
          const cited = annotations.get(block) ?? [];
          if (type === "refusal") parts.push({ type, text });
          else
            parts.push({
              type: "text",
              text,
              ...(cited.length ? { annotations: cited } : {}),
              ...(logprobs ? { logprobs } : {}),
            });
          const end = characterCount(text);
          const cites = block === fileMessage ? files.map((file) => fileCitation(file, end)) : [];
          chunks.push(...finishMessage(block, [...cited, ...cites]));
        }
      }
      if (files.length) parts.push({ type: "files", files });
      const response = responsesResponseCodec.encode(
        { id, parts, finish, usage },
        { model, created, responsesToolBindings: bindings },
      );
      const items = Array.isArray(response.output) ? response.output : [];
      return [
        ...chunks,
        ...items.map((item, index) =>
          event("response.output_item.done", { output_index: index, item }),
        ),
        event(`response.${responsesOutcome(finish).status}`, { response }),
      ];
    },
  };
}
