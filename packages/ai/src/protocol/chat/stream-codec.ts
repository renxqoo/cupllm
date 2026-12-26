import type { StreamCodec } from "../ir/stream.ts";
import { createChatStreamDecoder } from "./stream-decode.ts";
import { createChatStreamWriter } from "./stream-write.ts";

export const chatStreamCodec: StreamCodec = {
  delivery: "interleaved",
  signsReasoning: false,
  endsWithSentinel: true,
  holdsTerminal: true,
  allowsTrailer: false,
  repeatsOutput: false,
  createDecoder: createChatStreamDecoder,
  createWriter: createChatStreamWriter,
};
