import type { StreamCodec } from "../ir/stream.ts";
import { createResponsesStreamDecoder } from "./stream-decode.ts";
import { createResponsesStreamWriter } from "./stream-write.ts";

export const responsesStreamCodec: StreamCodec = {
  delivery: "closed",
  signsReasoning: false,
  endsWithSentinel: false,
  holdsTerminal: false,
  allowsTrailer: false,
  repeatsOutput: true,
  createDecoder: createResponsesStreamDecoder,
  createWriter: createResponsesStreamWriter,
};
