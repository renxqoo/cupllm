import type { RequestCodec } from "../ir/request-codec.ts";
import { decodeGeminiRequest } from "./request-decode.ts";
import { encodeGeminiRequest } from "./request-encode.ts";

export const geminiRequestCodec: RequestCodec = {
  limits: {
    toolName: { pattern: /^[a-zA-Z_][a-zA-Z0-9_-]{0,127}$/, maxLength: 128 },
    acceptsText: (text) => text.length > 0,
    keepsRefusals: false,
    keepsInstructionTurns: false,
    requiresToolsForHistory: false,
    requiresToolsForParallelCalls: false,
    rejectsTrailingWhitespace: false,
  },
  decode: decodeGeminiRequest,
  encode: encodeGeminiRequest,
};
