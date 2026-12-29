import type { RequestDecodeContext } from "../ir/request-codec.ts";
import { checkRequestFields } from "../shared/request-body.ts";
import { decodeSampling, readOutputLimit } from "../shared/sampling.ts";
import { jsonArguments } from "../shared/tools.ts";
import { readCandidates, readLogprobsRequest } from "../shared/output-options.ts";
import { readHostedOptions, takeHostedTool } from "../shared/hosted-tool.ts";
import { extractGeminiGenerationConfig } from "./fields.ts";
import { decodeGeminiOutputFormat } from "./output-format.ts";
import { decodeGeminiTools } from "./tools.ts";
import { geminiThinkingPath } from "../shared/reasoning.ts";
import { isPresent, pickAlias, requestsGeminiOutput } from "./fields.ts";
import {
  geminiThinkingLevels,
  type AudioOutput,
  type GeminiThinkingConfig,
  type Part,
} from "../ir/request.ts";
import { messageEnvelopeFields } from "../policy/fields.ts";
import { decodeInlineAudio, geminiAudioFormat } from "../shared/audio.ts";
import {
  imageMediaType,
  inlineImage,
  inlineDocument,
  isDocumentMediaType,
  isProviderFileUri,
  isVideoMediaType,
  readVideoUrl,
  remoteDocument,
} from "../shared/document.ts";
import { openReasoningSeal } from "../shared/reasoning-seal.ts";
import { numberLiteral } from "../wire/json.ts";
import { object, optionalObject, text } from "../../values/errors.ts";

type JsonObject = Record<string, unknown>;

const codeHistoryFields = [
  "executableCode",
  "executable_code",
  "codeExecutionResult",
  "code_execution_result",
];

function decodeContents(body: JsonObject, ctx: RequestDecodeContext): void {
  const { mode, recordDrop, lossy, unsupported, list, onlyKeys, append: add } = ctx;
  const sysRaw = pickAlias(
    body,
    "systemInstruction",
    "system_instruction",
    "systemInstruction",
    unsupported,
  );
  const system = optionalObject(sysRaw);
  onlyKeys(system, ["parts", "role"], "systemInstruction");
  if (system.parts) {
    add(
      "system",
      list(system.parts).map((raw) => {
        const part = object(raw);
        onlyKeys(part, ["text"], "systemInstruction.parts");
        return { type: "text", text: text(part.text) };
      }),
    );
  }
  const unanswered: { id: string; sourceId: string; name: string }[] = [];
  const usedIds = new Set<string>();
  let generatedIds = 0;
  function allocateId(sourceId: string) {
    let id = sourceId;
    while (!id || usedIds.has(id)) id = `gemini_call_${generatedIds++}`;
    usedIds.add(id);
    return id;
  }
  for (const raw of list(body.contents)) {
    const message = object(raw);
    const role = message.role === "" ? "user" : (message.role ?? "user");
    ctx.onlyMessageKeys(message, messageEnvelopeFields("gemini", message)!, "content");
    const parts: Part[] = [];
    for (const value of list(message.parts)) {
      const part = object(value);
      const working: Record<string, unknown> = { ...part };
      if (isPresent(working.thoughtSignature) && isPresent(working.thought_signature)) {
        unsupported("Gemini thought/signature");
      }
      if (working.thoughtSignature === null) delete working.thoughtSignature;
      if (working.thought_signature === null) delete working.thought_signature;
      const sigKey =
        working.thoughtSignature !== undefined
          ? "thoughtSignature"
          : working.thought_signature !== undefined
            ? "thought_signature"
            : undefined;
      const seal =
        sigKey !== undefined && working.thought === true
          ? openReasoningSeal(working[sigKey])
          : undefined;
      if (seal && sigKey) delete working[sigKey];
      else if (sigKey !== undefined) {
        if (mode === "compat") {
          recordDrop("part.thoughtSignature");
          delete working[sigKey];
        } else {
          unsupported("Gemini thought/signature");
        }
      }
      if (working.thought !== undefined) {
        if (working.thought === true) {
          onlyKeys(working, ["thought", "text"], "part");
          if (typeof working.text !== "string") unsupported("Gemini thought/signature");
          let thought = working.text as string;
          let proof = seal?.(thought);
          if (seal && !proof?.redacted)
            for (let last = parts.at(-1); last?.type === "reasoning"; last = parts.at(-1)) {
              if (last.signature || last.redacted) break;
              thought = last.text + thought;
              proof = seal(thought);
              parts.pop();
            }
          if (seal && !proof) {
            lossy("reasoning_history.signature");
          }
          parts.push({ type: "reasoning", text: thought, ...proof });
          continue;
        }
        if (working.thought === false) {
          delete working.thought;
        } else {
          unsupported("Gemini thought/signature");
        }
      }
      for (const field of ["videoMetadata", "video_metadata"])
        if (working[field] !== undefined) {
          if (isPresent(working[field])) unsupported(`part.${field}`);
          delete working[field];
        }
      if (Object.keys(working).length === 0) continue;
      const codeField = codeHistoryFields.find((field) => working[field] !== undefined);
      if (codeField && role === "model") {
        lossy(`part.${codeField}`);
        continue;
      }
      onlyKeys(
        working,
        [
          "text",
          "inlineData",
          "inline_data",
          "fileData",
          "file_data",
          "functionCall",
          "function_call",
          "functionResponse",
          "function_response",
        ],
        "part",
      );
      if (Object.keys(working).length !== 1) unsupported("combined Gemini part fields");
      const inlineData = working.inlineData ?? working.inline_data;
      const fileData = working.fileData ?? working.file_data;
      const functionCall = working.functionCall ?? working.function_call;
      const functionResponse = working.functionResponse ?? working.function_response;
      if (typeof working.text === "string") {
        parts.push({ type: "text", text: working.text });
      } else if (inlineData) {
        const data = object(inlineData);
        onlyKeys(data, ["mimeType", "mime_type", "data"], "inlineData");
        const mime = pickAlias(data, "mimeType", "mime_type", "inlineData.mimeType", unsupported);
        if (typeof mime === "string" && mime.startsWith("audio/")) {
          if (role !== "user") unsupported("inlineData audio role");
          parts.push(
            decodeInlineAudio(geminiAudioFormat(mime), data.data, "inlineData audio", unsupported),
          );
        } else if (isVideoMediaType(mime)) {
          if (role !== "user") unsupported("inlineData video role");
          parts.push(readVideoUrl(`data:${mime};base64,${text(data.data)}`, unsupported));
        } else if (isDocumentMediaType(mime)) {
          parts.push(inlineDocument(mime, data.data, {}, unsupported));
        } else {
          parts.push(inlineImage(data.data, mime, unsupported));
        }
      } else if (fileData) {
        const data = object(fileData);
        onlyKeys(data, ["mimeType", "mime_type", "fileUri", "file_uri"], "fileData");
        const uri = pickAlias(data, "fileUri", "file_uri", "fileData.fileUri", unsupported);
        const mime = pickAlias(data, "mimeType", "mime_type", "fileData.mimeType", unsupported);
        if (isVideoMediaType(mime)) {
          if (role !== "user") unsupported("fileData video role");
          parts.push({ ...readVideoUrl(uri, unsupported), mime });
        } else if (isDocumentMediaType(mime)) parts.push(remoteDocument(uri, {}, unsupported));
        else {
          const image = {
            type: "image" as const,
            url: text(uri),
            mime: imageMediaType(mime, unsupported),
          };
          if (isProviderFileUri(image.url)) unsupported("fileData.fileUri");
          parts.push(image);
        }
      } else if (functionCall) {
        const call = object(functionCall);
        onlyKeys(call, ["id", "name", "args"], "functionCall");
        const sourceId = text(call.id);
        if (
          sourceId &&
          usedIds.has(sourceId) &&
          unanswered.some((call) => call.sourceId === sourceId)
        )
          unsupported("duplicate pending Gemini call ID");
        const id = allocateId(sourceId);
        const name = text(call.name);
        unanswered.push({ id, sourceId, name });
        parts.push({ type: "call", id, name, arguments: jsonArguments(call.args) });
      } else if (functionResponse) {
        const response = object(functionResponse);
        onlyKeys(response, ["id", "name", "response"], "functionResponse");
        const result = response.response;
        if (!result || typeof result !== "object" || Array.isArray(result))
          unsupported("functionResponse.response");
        const id = text(response.id);
        const name = text(response.name);
        let index = unanswered.findIndex((call) =>
          id ? call.sourceId === id : !call.sourceId && call.name === name,
        );
        if (!id && index < 0) index = unanswered.findIndex((call) => call.name === name);
        const answered = index < 0 ? undefined : unanswered.splice(index, 1)[0];
        if (id && !answered && usedIds.has(id))
          unsupported("Gemini tool result without a pending call");
        parts.push({
          type: "result",
          id: answered?.id ?? id,
          name,
          content: result,
        });
      } else {
        unsupported("Gemini part");
      }
    }
    add(role, parts);
  }
}

export function decodeGeminiThinking(
  generation: Record<string, unknown>,
  unsupported: RequestDecodeContext["unsupported"],
  onlyKeys?: RequestDecodeContext["onlyKeys"],
  options?: {
    allowUnknownLevel?: boolean;
    onUnknownLevel?: () => void;
    onThinkingConfig?: (info: { hasExplicitLevel: boolean }) => void;
  },
): GeminiThinkingConfig | undefined {
  const path = geminiThinkingPath;
  const raw = pickAlias(generation, "thinkingConfig", "thinking_config", path, unsupported);
  if (!isPresent(raw)) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return unsupported(path);
  const config = object(raw);
  onlyKeys?.(
    config,
    [
      "thinkingLevel",
      "thinking_level",
      "thinkingBudget",
      "thinking_budget",
      "includeThoughts",
      "include_thoughts",
    ],
    path,
  );
  const level = pickAlias(
    config,
    "thinkingLevel",
    "thinking_level",
    `${path}.thinkingLevel`,
    unsupported,
  );
  const budget = pickAlias(
    config,
    "thinkingBudget",
    "thinking_budget",
    `${path}.thinkingBudget`,
    unsupported,
  );
  const thoughts = pickAlias(
    config,
    "includeThoughts",
    "include_thoughts",
    `${path}.includeThoughts`,
    unsupported,
  );
  if (level !== undefined && budget !== undefined) return unsupported(path);
  const normalized: GeminiThinkingConfig = {};
  if (budget !== undefined) {
    const budgetKey = isPresent(config.thinkingBudget) ? "thinkingBudget" : "thinking_budget";
    if (
      typeof budget !== "number" ||
      !Number.isInteger(budget) ||
      budget < -1 ||
      budget > 2147483647 ||
      numberLiteral(config, budgetKey) !== undefined
    )
      return unsupported(`${path}.thinkingBudget`);
    normalized.thinkingBudget = budget;
  }
  if (thoughts !== undefined) {
    if (typeof thoughts !== "boolean") return unsupported(`${path}.includeThoughts`);
    normalized.includeThoughts = thoughts;
  }
  if (level !== undefined) {
    if (typeof level !== "string" || level.trim().length === 0)
      return unsupported(`${path}.thinkingLevel`);
    const upper = level.trim().toUpperCase();
    if (upper !== "THINKING_LEVEL_UNSPECIFIED") {
      const match = geminiThinkingLevels.find((value) => value === upper);
      if (match) {
        normalized.thinkingLevel = match;
      } else if (options?.allowUnknownLevel) {
        options.onUnknownLevel?.();
      } else {
        return unsupported(`${path}.thinkingLevel`);
      }
    }
  }
  options?.onThinkingConfig?.({ hasExplicitLevel: level !== undefined });
  return normalized;
}

function takeSearch(source: JsonObject, ctx: RequestDecodeContext): JsonObject {
  const { body, tool } = takeHostedTool(
    source,
    "web search",
    (entry) => {
      const keys = Object.keys(entry);
      return keys.length === 1 && (keys[0] === "googleSearch" || keys[0] === "google_search");
    },
    ctx,
  );
  if (!tool) return body;
  const options = optionalObject(tool.googleSearch ?? tool.google_search);
  for (const key of Object.keys(options))
    if (isPresent(options[key])) ctx.unsupported(`tools.web_search.${key}`);
  ctx.result.webSearch = {};
  return body;
}

function takeCode(source: JsonObject, ctx: RequestDecodeContext): JsonObject {
  const { body, tool } = takeHostedTool(
    source,
    "code execution",
    (entry) => {
      const keys = Object.keys(entry);
      return keys.length === 1 && (keys[0] === "codeExecution" || keys[0] === "code_execution");
    },
    ctx,
  );
  if (!tool) return body;
  const options = optionalObject(tool.codeExecution ?? tool.code_execution);
  readHostedOptions(options, "tools.code_execution", [], [], ctx);
  ctx.result.codeExecution = {};
  return body;
}

function readSpeech(config: JsonObject, ctx: RequestDecodeContext): void {
  const speech = optionalObject(config.speechConfig ?? config.speech_config);
  if (!requestsGeminiOutput(config, "AUDIO")) {
    if (Object.keys(speech).length) ctx.lossy("generationConfig.speechConfig");
    return;
  }
  const { unsupported, onlyKeys } = ctx;
  const path = "generationConfig.speechConfig";
  onlyKeys(speech, ["voiceConfig", "voice_config", "languageCode", "language_code"], path);
  if (isPresent(speech.languageCode ?? speech.language_code)) ctx.lossy(`${path}.languageCode`);
  const voiceConfig = optionalObject(
    pickAlias(speech, "voiceConfig", "voice_config", `${path}.voiceConfig`, unsupported),
  );
  onlyKeys(voiceConfig, ["prebuiltVoiceConfig", "prebuilt_voice_config"], `${path}.voiceConfig`);
  const prebuilt = optionalObject(
    voiceConfig.prebuiltVoiceConfig ?? voiceConfig.prebuilt_voice_config,
  );
  const voice = text(prebuilt.voiceName ?? prebuilt.voice_name);
  const output: AudioOutput = { format: "pcm16", ...(voice ? { voice } : {}) };
  ctx.result.audioOutput = output;
}

export function decodeGeminiRequest(source: JsonObject, ctx: RequestDecodeContext): void {
  const { result } = ctx;
  const body = takeCode(takeSearch(source, ctx), ctx);
  checkRequestFields(body, "gemini", ctx);
  decodeContents(body, ctx);
  const config = extractGeminiGenerationConfig(body, ctx);
  readLogprobsRequest(config.responseLogprobs ?? config.response_logprobs, config.logprobs, ctx);
  readCandidates(config.candidateCount ?? config.candidate_count, "candidateCount", ctx);
  if (requestsGeminiOutput(config, "IMAGE")) result.imageOutput = true;
  readSpeech(config, ctx);
  const thinking = decodeGeminiThinking(config, ctx.unsupported, ctx.onlyKeys);
  if (thinking) {
    result.geminiThinking = thinking;
    if (thinking.includeThoughts === false) result.thinkingDisplay = "omitted";
  }
  const maxKey = isPresent(config.maxOutputTokens) ? "maxOutputTokens" : "max_output_tokens";
  readOutputLimit(config[maxKey], ctx, numberLiteral(config, maxKey));
  decodeSampling(
    config,
    {
      temperature: ["temperature"],
      topP: ["topP", "top_p"],
      topK: ["topK", "top_k"],
      stop: ["stopSequences", "stop_sequences"],
    },
    ctx,
  );
  decodeGeminiTools(body, ctx);
  const format = decodeGeminiOutputFormat(config, ctx);
  if (format) result.outputFormat = format;
}
