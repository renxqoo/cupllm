import type { RequestCodec } from "../ir/request-codec.ts";
import { decodeChatRequest } from "./request-decode.ts";
import { encodeChatRequest } from "./request-encode.ts";

export const chatRequestCodec: RequestCodec = {
  limits: {
    toolName: { pattern: /^[a-zA-Z0-9_-]{1,64}$/, maxLength: 64 },
    callId: /^[\s\S]{1,40}$/,
    acceptsText: () => true,
    keepsRefusals: true,
    keepsInstructionTurns: true,
    requiresToolsForHistory: false,
    requiresToolsForParallelCalls: true,
    rejectsTrailingWhitespace: false,
  },
  decode: decodeChatRequest,
  encode: encodeChatRequest,
};
