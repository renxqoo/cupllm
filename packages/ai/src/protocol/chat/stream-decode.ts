import { readFinish } from "../ir/finish.ts";
import { chatFinishes } from "./finish.ts";
import { readChatImages } from "./images.ts";
import { chatPcmMime } from "../shared/audio-output.ts";
import { readOpenAILogprobs } from "../shared/logprobs.ts";
import { readChatCitations } from "./citations.ts";
import type { StreamDecoder, StreamDecoderContext, StreamNonTextOutput } from "../ir/stream.ts";
import type { Completion } from "../ir/response.ts";
import { readUpstreamRefusal } from "../shared/output-parts.ts";
import { type UrlCitation } from "../shared/citations.ts";
import {
  isPlainChatMessage,
  observeChatContent,
  observePlaintext,
  observeToolPlaintext,
} from "../usage/plaintext.ts";
import { readChatContent, readChatReasoning } from "../wire/conversation-text.ts";
import { hasChatToolDelta } from "../wire/sse.ts";
import { ModelError, optionalObject, providerObject as object, text } from "../../values/errors.ts";

const sameIndexStep = 1 / 8192;

function createToolSlots() {
  const open = new Map<number, { slot: number; id: string }>();
  let lastIndex = 0;
  return (call: Record<string, unknown>, name: string): number => {
    const index = typeof call.index === "number" ? call.index : lastIndex;
    lastIndex = index;
    const id = text(call.id);
    const known = open.get(index);
    if (known && !(name && id && known.id && id !== known.id)) {
      known.id ||= id;
      return known.slot;
    }
    const slot = known ? known.slot + sameIndexStep : index + 1;
    open.set(index, { slot, id });
    return slot;
  };
}

export function createChatStreamDecoder({
  candidate,
  observed,
  metering,
  sink,
  reasoningPath,
}: StreamDecoderContext): StreamDecoder {
  const convert = sink !== undefined;
  const citations: UrlCitation[] = [];
  let imageIndex = 0;
  const toolSlot = createToolSlots();
  return {
    citations: () => citations,
    decode(_event, body, _rawType, trackSourceContent, pushDelta) {
      let hasSourceText = false;
      let hasChatTool = false;
      let hasNamedTool = false;
      let nonTextOutput: StreamNonTextOutput | undefined;
      let addsThought = false;
      let finish: Completion["finish"] | undefined;
      const choices = Array.isArray(body.choices) ? body.choices : [];
      if (convert && choices.length > 1)
        throw new ModelError(502, "conversion_loss", "Multiple stream choices cannot be converted");
      for (const raw of choices) {
        const choice = object(raw);
        const index = Number(choice.index ?? candidate);
        if (index !== candidate)
          throw new ModelError(502, "invalid_upstream", "Choice index exceeds requested count");
        const rawDelta = choice.delta;
        let reasoningDelta: string | undefined;
        if (rawDelta !== null && typeof rawDelta === "object" && !Array.isArray(rawDelta)) {
          const d = rawDelta as Record<string, unknown>;
          metering.observeChatDelta(
            choices.length === 1 && isPlainChatMessage(d),
            typeof d.content === "string" && d.content.length > 0,
          );
          if (d.audio) {
            if (text(optionalObject(d.audio).data)) (nonTextOutput ??= {}).audio = true;
          }
          if (trackSourceContent && !hasChatTool) hasChatTool = hasChatToolDelta(d);
          reasoningDelta = readChatReasoning(d, reasoningPath, convert);
          if (!convert && !reasoningDelta) reasoningDelta = text(d.reasoning_content);
          if (reasoningDelta) {
            addsThought = true;
            observePlaintext(observed, reasoningDelta);
          }
          if (observeChatContent(observed, d.content)) hasSourceText = true;
          if (typeof d.refusal === "string" && d.refusal.length > 0) {
            hasSourceText = true;
            observePlaintext(observed, d.refusal);
          }
          if (
            d.function_call &&
            typeof d.function_call === "object" &&
            !Array.isArray(d.function_call)
          ) {
            const fn = optionalObject(d.function_call);
            hasNamedTool ||= Boolean(text(fn.name).trim());
            observeToolPlaintext(observed, fn);
          }
          if (Array.isArray(d.tool_calls)) {
            for (const rawCall of d.tool_calls) {
              const call = optionalObject(rawCall);
              const fn = optionalObject(call.function);
              const custom = optionalObject(call.custom);
              hasNamedTool ||= Boolean(text(fn.name ?? custom.name).trim());
              observeToolPlaintext(observed, fn);
              observeToolPlaintext(observed, { name: custom.name, arguments: custom.input });
            }
          }
        }
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
          if (typeof choice.finish_reason !== "string" || !choice.finish_reason)
            throw new ModelError(502, "invalid_upstream", "Invalid choice completion reason");
          metering.observeChatFinish(choice.finish_reason);
        }
        if (sink) {
          const delta = optionalObject(choice.delta);
          const refusal = readUpstreamRefusal(delta.refusal ?? "");
          if (refusal) pushDelta({ type: "refusal", index: 0, text: refusal });
          for (const citation of readChatCitations(delta.annotations)) {
            sink.retainCitation(citation);
            citations.push(citation);
          }
          if (reasoningDelta) pushDelta({ type: "reasoning", index: 0, text: reasoningDelta });
          let logprobs = readOpenAILogprobs(optionalObject(choice.logprobs).content);
          for (const value of readChatContent(delta.content)) {
            pushDelta({ type: "text", index: 0, text: value, ...(logprobs ? { logprobs } : {}) });
            if (value) logprobs = undefined;
          }
          const sound = optionalObject(delta.audio);
          if (text(sound.transcript)) {
            hasSourceText = true;
            observePlaintext(observed, text(sound.transcript));
            pushDelta({ type: "text", index: 0, text: text(sound.transcript) });
          }
          if (text(sound.data))
            pushDelta({
              type: "audio",
              index: 0,
              text: "",
              audio: { mime: chatPcmMime, data: text(sound.data) },
            });
          for (const image of readChatImages(delta.images)) {
            (nonTextOutput ??= {}).image = true;
            pushDelta({ type: "image", index: imageIndex++, text: "", image });
          }
          if (delta.function_call) {
            const { name, arguments: args } = object(delta.function_call);
            pushDelta({
              type: "tool",
              index: 0,
              text: text(args),
              ...(name ? { name: text(name) } : {}),
            });
          }
          if (Array.isArray(delta.tool_calls))
            for (const rawCall of delta.tool_calls) {
              const call = object(rawCall);
              const fn = optionalObject(call.function);
              pushDelta({
                type: "tool",
                index: toolSlot(call, text(fn.name)),
                text: text(fn.arguments),
                ...(call.id ? { id: text(call.id) } : {}),
                ...(fn.name ? { name: text(fn.name) } : {}),
              });
            }
          finish = readFinish(choice.finish_reason, chatFinishes) ?? finish;
        }
      }
      return {
        terminal: false,
        hasSourceText,
        hasChatTool,
        hasNamedTool,
        ...(nonTextOutput && { nonTextOutput }),
        addsThought,
        finish,
      };
    },
  };
}
