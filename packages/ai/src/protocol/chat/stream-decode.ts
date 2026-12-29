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
import { optionalObject, text } from "../../values/errors.ts";

const sameIndexStep = 1 / 8192;

function createToolSlots() {
  const open = new Map<number, { slot: number; id: string }>();
  let lastIndex = 0;
  return (call: Record<string, unknown>, name: string): number => {
    const index =
      typeof call.index === "number" && Number.isSafeInteger(call.index) && call.index >= 0
        ? call.index
        : lastIndex;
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
  observed,
  metering,
  sink,
  reasoningPath,
  adaptations,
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
      for (const raw of choices) {
        const choice = optionalObject(raw);
        const rawDelta = choice.delta;
        let reasoningDelta: string | undefined;
        if (rawDelta !== null && typeof rawDelta === "object" && !Array.isArray(rawDelta)) {
          const d = rawDelta as Record<string, unknown>;
          metering.observeChatDelta(
            choices.length === 1 && isPlainChatMessage(d),
            typeof d.content === "string" && d.content.length > 0,
          );
          if (d.audio) {
            const sound = optionalObject(d.audio);
            if (text(sound.data)) (nonTextOutput ??= {}).audio = true;
            if (!convert && text(sound.transcript)) {
              hasSourceText = true;
              observePlaintext(observed, text(sound.transcript));
            }
          }
          if (!convert && readChatImages(d.images).length > 0) {
            (nonTextOutput ??= {}).image = true;
          }
          if (trackSourceContent && !hasChatTool) hasChatTool = hasChatToolDelta(d);
          reasoningDelta = readChatReasoning(d, reasoningPath, convert ? adaptations : undefined);
          if (!convert && !reasoningDelta)
            reasoningDelta = text(d.reasoning_content) || text(d.reasoning);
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
              hasNamedTool ||= Boolean(text(fn.name).trim() || text(custom.name).trim());
              observeToolPlaintext(observed, fn);
              observeToolPlaintext(observed, { name: custom.name, arguments: custom.input });
            }
          }
        }
        if (typeof choice.finish_reason === "string" && choice.finish_reason)
          metering.observeChatFinish(choice.finish_reason);
        if (sink) {
          const delta = optionalObject(choice.delta);
          const refusal = readUpstreamRefusal(delta.refusal, adaptations);
          if (refusal) pushDelta({ type: "refusal", index: 0, text: refusal });
          for (const citation of readChatCitations(delta.annotations, adaptations)) {
            sink.retainCitation(citation);
            citations.push(citation);
          }
          if (reasoningDelta) pushDelta({ type: "reasoning", index: 0, text: reasoningDelta });
          let logprobs = readOpenAILogprobs(optionalObject(choice.logprobs).content, adaptations);
          for (const value of readChatContent(delta.content, adaptations)) {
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
            const { name, arguments: args } = optionalObject(delta.function_call);
            pushDelta({
              type: "tool",
              index: 0,
              text: text(args),
              ...(name ? { name: text(name) } : {}),
            });
          }
          if (Array.isArray(delta.tool_calls))
            for (const rawCall of delta.tool_calls) {
              const call = optionalObject(rawCall);
              const fn = optionalObject(call.function);
              pushDelta({
                type: "tool",
                index: toolSlot(call, text(fn.name)),
                text: text(fn.arguments),
                ...(call.id ? { id: text(call.id) } : {}),
                ...(fn.name ? { name: text(fn.name) } : {}),
              });
            }
          const answered = observed.chunks > 0 || nonTextOutput !== undefined;
          finish = readFinish(choice.finish_reason, chatFinishes, answered) ?? finish;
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
