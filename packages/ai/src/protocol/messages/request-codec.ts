import type { RequestCodec } from "../ir/request-codec.ts";
import { decodeMessagesRequest } from "./request-decode.ts";
import { encodeMessagesRequest } from "./request-encode.ts";

export const messagesRequestCodec: RequestCodec = {
  limits: {
    toolName: { pattern: /^[a-zA-Z0-9_-]{1,128}$/, maxLength: 128 },
    callId: /^[a-zA-Z0-9_-]{1,64}$/,
    acceptsText: (text) => /\S/.test(text),
    keepsRefusals: false,
    keepsInstructionTurns: false,
    requiresToolsForHistory: true,
    requiresToolsForParallelCalls: false,
    rejectsTrailingWhitespace: true,
  },
  decode: decodeMessagesRequest,
  encode: encodeMessagesRequest,
};
