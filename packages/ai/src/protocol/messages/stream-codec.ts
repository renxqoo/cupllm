import type { StreamCodec } from "../ir/stream.ts";
import { createMessagesStreamDecoder } from "./stream-decode.ts";
import { createMessagesStreamWriter } from "./stream-write.ts";

export const messagesStreamCodec: StreamCodec = {
  delivery: "closed",
  signsReasoning: true,
  endsWithSentinel: false,
  holdsTerminal: true,
  allowsTrailer: false,
  repeatsOutput: false,
  createDecoder: createMessagesStreamDecoder,
  createWriter: createMessagesStreamWriter,
};
