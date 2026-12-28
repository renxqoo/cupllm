import { optionalObject, text } from "../values/errors.ts";
import type { PlaygroundOperation } from "../values/vocabulary.ts";
import {
  playgroundRecords,
  readGeminiPlaygroundText,
  type PlaygroundText,
} from "./playground/request.ts";
import {
  executePlaygroundRun,
  type PlaygroundRun,
  type PlaygroundRunOptions,
} from "./playground/runner.ts";
import { readChatContent, readMessagesText } from "./wire/conversation-text.ts";

export {
  buildPlaygroundCurl,
  buildPlaygroundRequest,
  playgroundImageUrls,
  playgroundProtocolHeaders,
  preparePlaygroundForwardBody,
  readPlaygroundResponse,
  type PlaygroundText,
  type PlaygroundTurn,
} from "./playground/request.ts";

export {
  extractPlaygroundUsage,
  readPlaygroundStream,
  type PlaygroundRequest,
  type PlaygroundUsage,
} from "./playground/runner.ts";

export function readPlaygroundDelta(
  operation: PlaygroundOperation,
  body: Record<string, unknown>,
): PlaygroundText {
  if (operation === "chat") {
    const delta = optionalObject(playgroundRecords(body.choices)[0]?.delta);
    return {
      text: readChatContent(delta.content).join(""),
      reasoning: text(delta.reasoning_content),
    };
  }
  if (operation === "responses") {
    const delta = text(body.delta);
    if (body.type === "response.output_text.delta") return { text: delta, reasoning: "" };
    if (
      body.type === "response.reasoning_summary_text.delta" ||
      body.type === "response.reasoning_text.delta"
    ) {
      return { text: "", reasoning: delta };
    }
    return { text: "", reasoning: "" };
  }
  if (operation === "messages") {
    const part =
      body.type === "content_block_start"
        ? readMessagesText(optionalObject(body.content_block))
        : body.type === "content_block_delta"
          ? readMessagesText(optionalObject(body.delta), true)
          : undefined;
    return {
      text: part?.type === "text" ? part.value : "",
      reasoning: part?.type === "reasoning" ? part.value : "",
    };
  }
  return readGeminiPlaygroundText(body);
}

export function runPlayground(options: PlaygroundRunOptions): Promise<PlaygroundRun> {
  return executePlaygroundRun(options, readPlaygroundDelta);
}
