import type { RequestEncodeContext } from "../ir/request-codec.ts";
import type { DocumentPart, Message, NormalRequest, ToolResultBlock } from "../ir/request.ts";
import {
  acceptAudio,
  acceptDocument,
  dropCacheControl,
  dropReasoningHistory,
  pdfFilename,
  resultText,
} from "../shared/media.ts";
import { jsonObjectInstruction } from "../shared/output-format.ts";
import {
  dropAdaptiveThinking,
  hasReasoningRequest,
  planReasoning,
  requireEffort,
  type ReasoningDialect,
} from "../shared/reasoning.ts";
import { encodeDecimals } from "../shared/sampling.ts";
import { prepareTools } from "../shared/tools.ts";
import { addTool } from "../shared/hosted-tool.ts";
import { codeOutputsInclude, logprobsInclude } from "../shared/output-options.ts";
import { approximateLocation, webSearchName } from "../shared/web-search.ts";
import { trackExactChild } from "../wire/json.ts";

type JsonObject = Record<string, unknown>;

const dialect: ReasoningDialect = { profileKinds: ["effort"], reportsThoughts: true };

function encodeDocument(part: DocumentPart, ctx: RequestEncodeContext): JsonObject[] {
  const inline = acceptDocument(part, "responses", ctx);
  return [
    ...(part.context ? [{ type: "input_text", text: part.context }] : []),
    inline
      ? { type: "input_file", filename: pdfFilename(part.title), file_data: part.url }
      : { type: "input_file", file_url: part.url },
  ];
}

function encodeBlock(block: ToolResultBlock, ctx: RequestEncodeContext): JsonObject[] {
  if (block.type === "text") return [{ type: "input_text", text: block.text }];
  if (block.type === "document") return encodeDocument(block, ctx);
  const detail = block.detail ? { detail: block.detail } : {};
  return [{ type: "input_image", image_url: block.url, ...detail }];
}

function encodeContent(
  message: Message,
  content: JsonObject[],
  position: number,
  reject: () => never,
) {
  if (!content.some((part) => part.type === "refusal"))
    return { type: "message", role: message.role, content };
  return {
    id: `msg_${position}`,
    status: "completed",
    type: "message",
    role: "assistant",
    content: content.map((part) =>
      part.type === "output_text"
        ? { ...part, annotations: [] }
        : part.type === "refusal"
          ? part
          : reject(),
    ),
  };
}

function encodeInput(request: NormalRequest, ctx: RequestEncodeContext): JsonObject[] {
  const input: JsonObject[] = [];
  const reject = () => ctx.unsupported("assistant refusal with non-text content");
  for (const message of request.messages) {
    let content: JsonObject[] = [];
    const flush = () => {
      if (content.length) input.push(encodeContent(message, content, input.length, reject));
      content = [];
    };
    for (const part of message.parts) {
      if (part.type === "reasoning") {
        dropReasoningHistory(part, ctx);
        continue;
      }
      dropCacheControl(part, ctx);
      switch (part.type) {
        case "text":
          content.push({
            type: message.role === "assistant" ? "output_text" : "input_text",
            text: part.text,
          });
          break;
        case "refusal":
          content.push({ type: "refusal", refusal: part.text });
          break;
        case "video":
          ctx.unsupported("video input for responses");
          break;
        case "audio":
          content.push({ type: "input_audio", input_audio: acceptAudio(part, "responses", ctx) });
          break;
        case "image":
        case "document":
          content.push(...encodeBlock(part, ctx));
          break;
        case "call":
          flush();
          input.push({
            type: "function_call",
            call_id: part.id,
            name: part.name,
            arguments: part.arguments,
          });
          break;
        case "result":
          if (!part.id) ctx.unsupported("tool result without call ID");
          flush();
          input.push({
            type: "function_call_output",
            call_id: part.id,
            output: part.blocks
              ? part.blocks.flatMap((block) => encodeBlock(block, ctx))
              : resultText(part.content),
          });
      }
    }
    flush();
  }
  return input;
}

function encodeReasoning(request: NormalRequest, body: JsonObject, ctx: RequestEncodeContext) {
  if (!hasReasoningRequest(request)) return;
  dropAdaptiveThinking(request, ctx);
  const plan = planReasoning(request, dialect, ctx);
  const { effort, display } = plan;
  const summarize =
    effort !== "none" &&
    (request.geminiThinking
      ? request.geminiThinking.includeThoughts === true
      : display === "summarized" || (effort !== undefined && display === undefined));
  if (effort === undefined && !summarize) return;
  requireEffort(plan, dialect);
  body.reasoning = {
    ...(effort !== undefined ? { effort } : {}),
    ...(summarize ? { summary: "auto" } : {}),
  };
}

function addInstruction(input: JsonObject[], text: string): void {
  const part = { type: "input_text", text };
  const first = input[0];
  if (first?.role === "system" && Array.isArray(first.content)) first.content.push(part);
  else input.unshift({ type: "message", role: "system", content: [part] });
}

export function encodeResponsesRequest(
  request: NormalRequest,
  ctx: RequestEncodeContext,
): JsonObject {
  const input = encodeInput(request, ctx);
  const body: JsonObject = { model: ctx.model, stream: request.stream };
  if (request.promptCacheKey !== undefined) body.prompt_cache_key = request.promptCacheKey;
  body.input = input;
  body.store = false;
  if (request.maxTokens !== undefined) body.max_output_tokens = request.maxTokens;
  if (request.parallelToolCalls !== undefined) body.parallel_tool_calls = request.parallelToolCalls;
  encodeReasoning(request, body, ctx);
  encodeDecimals(request, body, { temperature: "temperature", topP: "top_p" });
  if (request.seed !== undefined) ctx.lossy("seed");
  if (request.topK !== undefined) ctx.lossy("top_k");
  if (request.stop?.length) ctx.lossy("stop");
  const format = request.outputFormat;
  if (format?.type === "json_object") {
    body.text = { format: { type: format.type } };
    if (format.needsInstruction) addInstruction(input, jsonObjectInstruction);
  } else if (format) {
    const { type, name = "response", ...details } = format;
    trackExactChild(body, format.schema);
    body.text = { format: { type, name, ...details } };
  }
  const tools = prepareTools(request, body, ctx, { strict: true, eagerInput: true });
  if (tools.length)
    body.tools = tools.map(({ name, description, schema, strict }) => ({
      type: "function",
      name,
      description,
      parameters: schema,
      ...(strict !== undefined ? { strict } : {}),
    }));
  const include: string[] = [];
  if (request.imageOutput) ctx.unsupported("image output");
  if (request.audioOutput) ctx.unsupported("audio output");
  if (request.verbosity)
    body.text = { ...(body.text as JsonObject | undefined), verbosity: request.verbosity.level };
  if (request.candidates) ctx.unsupported("several candidates");
  if (request.logprobs) {
    include.push(logprobsInclude);
    if (request.logprobs.top) body.top_logprobs = request.logprobs.top;
  }
  const { toolChoice: choice, webSearch, codeExecution } = request;
  if (codeExecution) {
    addTool(body, { type: "code_interpreter", container: { type: "auto" } });
    include.push(codeOutputsInclude);
  }
  if (include.length) body.include = include;
  if (choice)
    body.tool_choice =
      typeof choice === "string" ? choice : { type: "function", name: choice.name };
  if (codeExecution?.forced) body.tool_choice = { type: "code_interpreter" };
  if (webSearch) {
    const { allowedDomains, blockedDomains, contextSize, location, maxUses, forced } = webSearch;
    const filters = {
      ...(allowedDomains ? { allowed_domains: allowedDomains } : {}),
      ...(blockedDomains ? { blocked_domains: blockedDomains } : {}),
    };
    addTool(body, {
      type: webSearchName,
      ...(Object.keys(filters).length ? { filters } : {}),
      ...approximateLocation(location),
      ...(contextSize ? { search_context_size: contextSize } : {}),
    });
    if (maxUses !== undefined) body.max_tool_calls = maxUses;
    if (forced) body.tool_choice = { type: webSearchName };
  }
  return body;
}
