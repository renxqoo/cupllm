import type { RequestCodec } from "../ir/request-codec.ts";
import { decodeResponsesRequest } from "./request-decode.ts";
import { encodeResponsesRequest } from "./request-encode.ts";

export const responsesRequestCodec: RequestCodec = {
  limits: {
    toolName: { pattern: /^[a-zA-Z0-9_-]{1,64}$/, maxLength: 64 },
    callId: /^[\s\S]{1,64}$/,
    acceptsText: () => true,
    keepsRefusals: true,
    keepsInstructionTurns: true,
    requiresToolsForHistory: false,
    requiresToolsForParallelCalls: false,
    rejectsTrailingWhitespace: false,
  },
  decode: decodeResponsesRequest,
  encode: encodeResponsesRequest,
};
