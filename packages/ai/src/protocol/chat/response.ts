import { optionalObject, text } from "../../values/errors.ts";
import { readFinish, type Finish } from "../ir/finish.ts";
import type { ToolBindings } from "../ir/request.ts";
import type {
  CompletionCandidate,
  OutputPart,
  ResponseCodec,
  ResponseEncodeContext,
} from "../ir/response.ts";
import { characterCount, offsetCitation } from "../shared/citations.ts";
import { chatPcmMime, encodeChatAudio } from "../shared/audio-output.ts";
import { encodeOpenAILogprobs, readOpenAILogprobs } from "../shared/logprobs.ts";
import {
  collectCitations,
  collectLogprobs,
  joinedText,
  omitMedia,
  OutputParts,
} from "../shared/output-parts.ts";
import { encodeThinkingBlock } from "../shared/thinking.ts";
import { publicUsage } from "../usage/public.ts";
import { readChatContent, readChatReasoning } from "../wire/conversation-text.ts";
import { chatCitation, readChatCitations } from "./citations.ts";
import { chatImage, readChatImages } from "./images.ts";
import { isLegacyRequest, readFinishedInput } from "./client-tools.ts";
import { chatFinishes, chatFinishReason } from "./finish.ts";

function readCalls(message: Record<string, unknown>, output: OutputParts): void {
  if (Array.isArray(message.tool_calls) && message.tool_calls.length)
    for (const raw of message.tool_calls) {
      const call = optionalObject(raw);
      const fn = optionalObject(call.function ?? call.custom);
      output.call(call.id, fn.name, fn.arguments ?? fn.input);
    }
  else if (message.function_call) {
    const { name, arguments: args } = optionalObject(message.function_call);
    output.call(undefined, name, args);
  }
}

function encodeCall(
  { id, name, arguments: args }: Extract<OutputPart, { type: "call" }>,
  finish: Finish,
  bindings: ToolBindings | undefined,
): Record<string, unknown>[] {
  if (bindings?.get(name)?.type !== "custom_tool_call")
    return [{ id, type: "function", function: { name, arguments: args } }];
  const input = readFinishedInput(args, finish);
  return input === undefined ? [] : [{ id, type: "custom", custom: { name, input } }];
}

function encodeChoice(
  { parts, finish }: CompletionCandidate,
  index: number,
  { created, audioFormat = "pcm16", toolBindings, adaptations }: ResponseEncodeContext,
) {
  const legacy = isLegacyRequest(toolBindings);
  const refusal = joinedText(parts, "refusal");
  const reasoning = joinedText(parts, "reasoning");
  const citations = collectCitations(parts);
  const logprobs = collectLogprobs(parts);
  const images = parts.flatMap((part) => (part.type === "image" ? [part] : []));
  const sound = parts.flatMap((part) => (part.type === "audio" ? [part] : []));
  const audio = encodeChatAudio(sound, audioFormat);
  if (sound.length && audio === undefined)
    omitMedia("audio", parts.length > sound.length, adaptations);
  const calls = parts.flatMap((part) =>
    part.type === "call" ? encodeCall(part, finish, toolBindings) : [],
  );
  const thinkingBlocks = parts.flatMap((part) =>
    part.type === "reasoning" && (part.signature || part.redacted)
      ? [encodeThinkingBlock(part)]
      : [],
  );
  return {
    index,
    message: {
      role: "assistant",
      content: joinedText(parts, "text") || null,
      ...(refusal ? { refusal } : {}),
      ...(citations.length ? { annotations: citations.map(chatCitation) } : {}),
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(thinkingBlocks.length ? { thinking_blocks: thinkingBlocks } : {}),
      ...(images.length ? { images: images.map(chatImage) } : {}),
      ...(audio
        ? {
            audio: {
              id: `audio_${crypto.randomUUID()}`,
              data: audio,
              expires_at: created,
              transcript: "",
            },
          }
        : {}),
      ...(calls.length
        ? legacy
          ? { function_call: calls[0]!.function }
          : { tool_calls: calls }
        : {}),
    },
    ...(logprobs.length
      ? { logprobs: { content: encodeOpenAILogprobs(logprobs), refusal: null } }
      : {}),
    finish_reason: chatFinishReason(finish, legacy),
  };
}

export const chatResponseCodec: ResponseCodec = {
  decode(_body, choices, { reasoningPath, thinkingDisplay, adaptations }) {
    const choice = optionalObject(choices[0]);
    const message = optionalObject(choice.message);
    const sound = optionalObject(message.audio);
    const output = new OutputParts(adaptations, thinkingDisplay);
    output.reasoning(readChatReasoning(message, reasoningPath, adaptations));
    const content = readChatContent(message.content, adaptations);
    const logprobs = readOpenAILogprobs(optionalObject(choice.logprobs).content, adaptations);
    const citations = readChatCitations(message.annotations, adaptations);
    if (citations.length) {
      const answer = content.join("");
      const length = characterCount(answer);
      output.text(
        answer,
        citations.map((citation) => offsetCitation(citation, 0, length)),
        logprobs,
      );
    } else if (logprobs) output.text(content.join(""), undefined, logprobs);
    else for (const value of content) output.text(value);
    if (text(sound.data))
      output.parts.push({ type: "audio", mime: chatPcmMime, data: text(sound.data) });
    output.text(text(sound.transcript));
    for (const image of readChatImages(message.images))
      output.parts.push({ type: "image", ...image });
    output.refusal(message.refusal);
    readCalls(message, output);
    const { parts } = output;
    return { parts, finish: readFinish(choice.finish_reason, chatFinishes, parts.length > 0) };
  },
  encode({ id, index, parts, finish, usage, alternatives = [] }, ctx) {
    const { created, model } = ctx;
    return {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index, parts, finish }, ...alternatives].map((candidate, position) =>
        encodeChoice(candidate, candidate.index ?? position, ctx),
      ),
      ...(usage ? { usage: publicUsage(usage, "chat") } : {}),
    };
  },
};
