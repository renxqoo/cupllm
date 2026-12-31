import { isPlainObject, text } from "../../values/errors.ts";
import type { StreamCodec, StreamNonTextOutput } from "../ir/stream.ts";
import { hasExtraPayload } from "../shared/native-payload.ts";
import { geminiMediaKind } from "../usage/modalities.ts";
import { createGeminiStreamDecoder } from "./stream-decode.ts";
import { createGeminiStreamWriter } from "./stream-write.ts";

const STANDARD_GEMINI_PART_FIELDS = new Set([
  "text",
  "thought",
  "thoughtSignature",
  "thought_signature",
  "functionCall",
  "function_call",
  "functionResponse",
  "function_response",
  "inlineData",
  "inline_data",
  "fileData",
  "file_data",
  "executableCode",
  "executable_code",
  "codeExecutionResult",
  "code_execution_result",
]);

export function hasGeminiPartPayload(part: unknown): boolean {
  if (!isPlainObject(part)) return false;
  const exec = part.executableCode ?? part.executable_code;
  if (isPlainObject(exec) && text(exec.code)) return true;
  return hasExtraPayload(part, STANDARD_GEMINI_PART_FIELDS);
}

function hasGeminiNativePayload(
  _type: string,
  body: Record<string, unknown>,
): StreamNonTextOutput | undefined {
  const candidates = body.candidates;
  if (!Array.isArray(candidates)) return undefined;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (!isPlainObject(candidate) || !isPlainObject(candidate.content)) continue;
    const parts = candidate.content.parts;
    if (!Array.isArray(parts)) continue;
    for (let j = 0; j < parts.length; j++) {
      if (hasGeminiPartPayload(parts[j])) return { other: true };
    }
  }
  return undefined;
}

export function hasGeminiNonTextOutput(body: Record<string, unknown>): boolean {
  const candidates = body.candidates;
  if (!Array.isArray(candidates)) return false;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (!isPlainObject(candidate) || !isPlainObject(candidate.content)) continue;
    const parts = candidate.content.parts;
    if (!Array.isArray(parts)) continue;
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      if (!isPlainObject(part)) continue;
      if (geminiMediaKind(part)) return true;
      const exec = part.executableCode ?? part.executable_code;
      if (isPlainObject(exec) && text(exec.code).length > 0) return true;
    }
  }
  return false;
}

export const geminiStreamCodec: StreamCodec = {
  delivery: "whole",
  signsReasoning: false,
  endsWithSentinel: false,
  holdsTerminal: false,
  allowsTrailer: true,
  repeatsOutput: false,
  hasNativePayload: hasGeminiNativePayload,
  hasNonTextOutput: (_type, body) => hasGeminiNonTextOutput(body),
  createDecoder: createGeminiStreamDecoder,
  createWriter: createGeminiStreamWriter,
};
