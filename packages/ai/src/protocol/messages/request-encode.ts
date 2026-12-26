import type { RequestEncodeContext } from "../ir/request-codec.ts";
import type {
  CacheControl,
  DocumentPart,
  Message,
  NormalRequest,
  ToolResultBlock,
} from "../ir/request.ts";
import {
  acceptDocument,
  dropImageDetail,
  dropReasoningHistory,
  readDataUrl,
  resultText,
} from "../shared/media.ts";
import { jsonObjectInstruction } from "../shared/output-format.ts";
import {
  dropAdaptiveThinking,
  geminiThinkingPath,
  hasReasoningRequest,
  planReasoning,
  requireEffort,
  standardEfforts,
  thinkingBudget,
  type ReasoningDialect,
} from "../shared/reasoning.ts";
import { encodeDecimals, limitStops } from "../shared/sampling.ts";
import { encodeThinkingBlock } from "../shared/thinking.ts";
import { readCallInput, prepareTools } from "../shared/tools.ts";
import { encodeTurns, type SystemText } from "../shared/turns.ts";
import { addTool } from "../shared/hosted-tool.ts";
import { approximateLocation, webSearchName } from "../shared/web-search.ts";
import { codeExecutionName } from "./code-execution.ts";
import { copyExact, trackExactChild } from "../wire/json.ts";
import { portableOutputSchema } from "./output-schema.ts";

type JsonObject = Record<string, unknown>;

const defaultMaxTokens = 32768;
const dialect: ReasoningDialect = {
  profileKinds: ["effort", "budget"],
  unprofiledEfforts: standardEfforts,
  reportsThoughts: false,
};

function cacheField(cacheControl: CacheControl | undefined): { cache_control?: CacheControl } {
  return cacheControl ? { cache_control: cacheControl } : {};
}

function encodeDocument(part: DocumentPart, ctx: RequestEncodeContext): JsonObject {
  const inline = acceptDocument(part, "messages", ctx);
  return {
    type: "document",
    source: inline
      ? { type: "base64", media_type: inline.mime, data: inline.data }
      : { type: "url", url: part.url },
    ...(part.title ? { title: part.title } : {}),
    ...(part.context ? { context: part.context } : {}),
  };
}

function encodeBlock(
  block: ToolResultBlock,
  ctx: RequestEncodeContext,
  detailPath?: string,
): JsonObject {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "document") return encodeDocument(block, ctx);
  dropImageDetail(block, ctx, detailPath);
  const inline = readDataUrl(block.url);
  return {
    type: "image",
    source: inline
      ? { type: "base64", media_type: inline.mime, data: inline.data }
      : { type: "url", url: block.url },
  };
}

function encodeMessage(message: Message, body: JsonObject, ctx: RequestEncodeContext): unknown[] {
  const signedRun = !message.parts.some(
    (part) => part.type === "reasoning" && part.text && !part.signature && !part.redacted,
  );
  return message.parts.flatMap((part): JsonObject[] => {
    const cache = cacheField(part.cacheControl);
    switch (part.type) {
      case "reasoning":
        if (signedRun && (part.signature || part.redacted)) return [encodeThinkingBlock(part)];
        dropReasoningHistory(part, ctx);
        return [];
      case "refusal":
        return ctx.unsupported("assistant refusal");
      case "audio":
        return ctx.unsupported(`input audio (${part.format}) for messages`);
      case "video":
        return ctx.unsupported("video input for messages");
      case "text":
      case "image":
      case "document":
        return [{ ...encodeBlock(part, ctx), ...cache }];
      case "call": {
        const input = readCallInput(part.arguments, ctx);
        trackExactChild(body, input);
        return [{ type: "tool_use", id: part.id, name: part.name, input, ...cache }];
      }
      case "result":
        if (!part.id) ctx.unsupported("tool result without call ID");
        return [
          {
            type: "tool_result",
            tool_use_id: part.id,
            content: part.blocks
              ? part.blocks.map((block) =>
                  encodeBlock(block, ctx, "function_call_output.image.detail"),
                )
              : resultText(part.content),
            ...cache,
          },
        ];
    }
  });
}

function encodeSystem(blocks: readonly SystemText[]): unknown {
  if (!blocks.some((block) => block.cacheControl))
    return blocks.map((block) => block.text).join("\n\n");
  return blocks.map(({ text, cacheControl }) => ({
    type: "text",
    text,
    ...cacheField(cacheControl),
  }));
}

function breaksBudgetThinking({ toolChoice, webSearch, messages }: NormalRequest): boolean {
  if (toolChoice === "required" || typeof toolChoice === "object" || webSearch?.forced) return true;
  const last = messages.at(-1);
  if (last?.role !== "user" || !last.parts.some(({ type }) => type === "result")) return false;
  const turn = messages.findLast(({ role }) => role === "assistant");
  return !turn?.parts.some(
    (part) => part.type === "reasoning" && Boolean(part.signature || part.redacted),
  );
}

function encodeReasoning(
  request: NormalRequest,
  body: JsonObject,
  ctx: RequestEncodeContext,
): boolean {
  if (!hasReasoningRequest(request)) return false;
  const { reasoningProfile: profile, defaultMaxTokens: maximum } = ctx.options;
  const display = request.thinkingDisplay;
  const adaptive =
    profile?.kind === "effort" && profile.adaptive
      ? { type: "adaptive", ...(display !== undefined && { display }) }
      : undefined;
  if (adaptive && request.adaptiveThinking && request.reasoningEffort === undefined) {
    body.thinking = adaptive;
    return true;
  }
  dropAdaptiveThinking(request, ctx);
  if (!request.geminiThinking && display !== undefined && !adaptive) ctx.lossy("thinking.display");
  const plan = planReasoning(request, dialect, ctx);
  const { effort, field } = plan;
  if (effort === undefined) return false;
  if (
    effort === "minimal" &&
    profile?.kind !== "budget" &&
    !(profile?.kind === "effort" && profile.values?.includes(effort))
  )
    ctx.unsupported(request.geminiThinking ? `${geminiThinkingPath}.thinkingLevel` : field);
  requireEffort(plan, dialect);
  if (profile?.kind === "budget") {
    const limit = Math.min(request.maxTokens ?? Infinity, maximum ?? Infinity);
    const outputLimit = Number.isFinite(limit) ? limit : defaultMaxTokens;
    const budget = thinkingBudget(profile, effort, outputLimit, plan.reject);
    if (budget === 0) body.thinking = { type: "disabled" };
    else if (budget === undefined || breaksBudgetThinking(request)) plan.lossy();
    else {
      body.thinking = { type: "enabled", budget_tokens: budget };
      return true;
    }
    return false;
  }
  if (effort === "none") {
    body.thinking = { type: "disabled" };
    return false;
  }
  body.output_config = { effort };
  if (adaptive) body.thinking = adaptive;
  return adaptive !== undefined;
}

function encodeSampling(
  request: NormalRequest,
  body: JsonObject,
  thinking: boolean,
  ctx: RequestEncodeContext,
): void {
  const sampling = copyExact(request, { ...request });
  if (sampling.topP === 1) delete sampling.topP;
  if (sampling.temperature !== undefined && sampling.temperature > 1) {
    ctx.lossy("temperature");
    sampling.temperature = 1;
  }
  if (thinking && sampling.temperature !== undefined) {
    if (sampling.temperature !== 1) ctx.lossy("temperature");
    delete sampling.temperature;
  }
  if (sampling.topP !== undefined && sampling.temperature === 1) delete sampling.temperature;
  if (
    sampling.topP !== undefined &&
    (sampling.temperature !== undefined || (thinking && sampling.topP < 0.95))
  ) {
    ctx.lossy("top_p");
    delete sampling.topP;
  }
  encodeDecimals(sampling, body, { temperature: "temperature", topP: "top_p" });
  if (request.seed !== undefined) ctx.lossy("seed");
  if (request.topK !== undefined) {
    if (thinking) ctx.lossy("top_k");
    else body.top_k = request.topK;
  }
  if (!request.stop) return;
  const stop = limitStops(request.stop, Infinity, ctx, (value) => /\S/.test(value));
  if (stop) body.stop_sequences = stop;
}

function encodeOutputFormat(
  format: NonNullable<NormalRequest["outputFormat"]>,
  body: JsonObject,
  system: SystemText[],
  ctx: RequestEncodeContext,
): void {
  if (format.type === "json_object") {
    ctx.lossy("response_format.json_object", "json_object output without a schema");
    system.push({ text: jsonObjectInstruction });
    return;
  }
  if (format.strict === true) ctx.lossy("strict_output_validation", "strict output validation");
  let constrained = false;
  const schema = portableOutputSchema(format.schema, () => (constrained = true));
  if (constrained) ctx.lossy("response_format.schema_constraints");
  trackExactChild(body, schema);
  body.output_config = {
    ...(body.output_config as JsonObject | undefined),
    format: { type: "json_schema", schema },
  };
}

function encodeToolChoice(request: NormalRequest): JsonObject | undefined {
  const { toolChoice: choice, parallelToolCalls: parallel } = request;
  if (!choice && (parallel === undefined || !request.tools.length)) return undefined;
  if (choice === "none") return { type: "none" };
  return {
    ...(typeof choice === "object"
      ? { type: "tool", name: choice.name }
      : { type: choice === "required" ? "any" : "auto" }),
    ...(parallel !== undefined ? { disable_parallel_tool_use: !parallel } : {}),
  };
}

export function encodeMessagesRequest(
  request: NormalRequest,
  ctx: RequestEncodeContext,
): JsonObject {
  const body: JsonObject = { model: ctx.model, stream: request.stream };
  if (typeof request.promptCacheKey === "string") ctx.lossy("prompt_cache_key");
  const { system, turns } = encodeTurns(
    request,
    {
      assistantRole: "assistant",
      text: (text) => ({ type: "text", text }),
      message: (message) => encodeMessage(message, body, ctx),
    },
    ctx,
  );
  if (request.outputFormat) encodeOutputFormat(request.outputFormat, body, system, ctx);
  body.messages = turns.map(({ role, parts }) => ({ role, content: parts }));
  if (system.length) body.system = encodeSystem(system);
  body.max_tokens = request.maxTokens ?? ctx.options.defaultMaxTokens ?? defaultMaxTokens;
  const format = body.output_config as JsonObject | undefined;
  const thinking = encodeReasoning(request, body, ctx);
  if (format) body.output_config = { ...(body.output_config as JsonObject), ...format };
  encodeSampling(request, body, thinking, ctx);
  const tools = prepareTools(request, body, ctx, { eagerInput: true, cacheControl: true });
  if (tools.length)
    body.tools = tools.map(
      ({ name, description, schema, eagerInputStreaming: eager, cacheControl }) => ({
        name,
        description,
        input_schema: schema,
        ...(eager !== undefined ? { eager_input_streaming: eager } : {}),
        ...cacheField(cacheControl),
      }),
    );
  const choice = encodeToolChoice(request);
  if (choice) body.tool_choice = choice;
  if (request.candidates) ctx.unsupported("several candidates");
  if (request.logprobs) ctx.unsupported("logprobs");
  if (request.imageOutput) ctx.unsupported("image output");
  if (request.audioOutput) ctx.unsupported("audio output");
  if (request.verbosity) ctx.lossy(request.verbosity.field);
  if (request.codeExecution) {
    addTool(body, { type: "code_execution_20250825", name: codeExecutionName });
    if (request.codeExecution.forced) body.tool_choice = { type: "tool", name: codeExecutionName };
  }
  if (request.webSearch) {
    const { allowedDomains, blockedDomains, contextSize, location, maxUses, forced } =
      request.webSearch;
    if (allowedDomains && blockedDomains) ctx.unsupported("combined web search domain filters");
    if (contextSize) ctx.lossy("tools.web_search.search_context_size");
    addTool(body, {
      type: "web_search_20250305",
      name: webSearchName,
      ...(maxUses !== undefined ? { max_uses: maxUses } : {}),
      ...(allowedDomains ? { allowed_domains: allowedDomains } : {}),
      ...(blockedDomains ? { blocked_domains: blockedDomains } : {}),
      ...approximateLocation(location),
    });
    if (forced) body.tool_choice = { type: "tool", name: webSearchName };
  }
  return body;
}
