import type { StreamCodec } from "../ir/stream.ts";
import { createGeminiStreamDecoder } from "./stream-decode.ts";
import { createGeminiStreamWriter } from "./stream-write.ts";

export const geminiStreamCodec: StreamCodec = {
  delivery: "whole",
  signsReasoning: false,
  endsWithSentinel: false,
  holdsTerminal: false,
  allowsTrailer: true,
  repeatsOutput: false,
  createDecoder: createGeminiStreamDecoder,
  createWriter: createGeminiStreamWriter,
};
