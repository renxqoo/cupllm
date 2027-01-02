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
  createTextField,
  createToolFields,
  isPlainChatMessage,
  observeChatContent,
  observePlaintext,
  observeToolPlaintext,
} from "../usage/plaintext.ts";
import { readChatContent, readChatReasoning } from "../wire/conversation-text.ts";
import { hasChatToolDelta } from "../wire/sse.ts";
import { isPlainObject, optionalObject, text } from "../../values/errors.ts";

type ToolSlot = {
  slot: number;
  index: number;
  id: string;
  moved?: number;
  fields: ReturnType<typeof createToolFields>;
};

function toolId(value: unknown) {
  const id = text(value);
  return id.trim() ? id : "";
}

function reportedIndex(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

type ToolGroup = { last: ToolSlot; parallel?: ToolSlot[] };
type Batch = { slots: ToolSlot[]; unnumbered: boolean };

function parallelCalls(calls: unknown[], previous: Batch | undefined) {
  if (calls.length < 2) return;
  const ids = new Set<string>();
  let unnumbered = true;
  for (const value of calls) {
    const call = optionalObject(value);
    const id = toolId(call.id);
    if (id) ids.add(id);
    if (reportedIndex(call.index) !== undefined) unnumbered = false;
  }
  const available = (slots: ToolSlot[]) => slots.filter((slot) => !ids.has(slot.id)).reverse();
  const aligned =
    previous?.slots.length === calls.length && (previous.unnumbered || unnumbered)
      ? available(previous.slots)
      : undefined;
  const groups = new Map<number, { remaining: ToolSlot[]; current: ToolSlot[] }>();
  function group(index: number, active: ToolGroup | undefined) {
    let order = groups.get(index);
    if (!order) {
      const remaining = aligned ?? available(active?.parallel ?? (active ? [active.last] : []));
      order = { remaining, current: [] };
      groups.set(index, order);
    }
    return order;
  }
  const batch: Batch = { slots: [], unnumbered };
  return { batch, group };
}

function createToolSlots(maxBytes: number) {
  const byIndex = new Map<number, ToolGroup>();
  const byId = new Map<string, ToolSlot>();
  let nextSlot = 1;
  let lastIndex = 0;
  let retained = 0;
  let previous: Batch | undefined;
  function begin(calls: unknown[]) {
    const parallel = parallelCalls(calls, previous);
    if (parallel) previous = parallel.batch;
    return parallel;
  }
  function place(
    id: string,
    reported: number | undefined,
    continuation: boolean,
    parallel: ReturnType<typeof parallelCalls>,
  ) {
    const identified = id ? byId.get(id) : undefined;
    const index = reported ?? lastIndex;
    const active = byIndex.get(index);
    let slot =
      identified ?? (parallel ? parallel.group(index, active).remaining.pop() : active?.last);
    if (!slot || (id && slot.id && id !== slot.id && !continuation)) {
      slot = { slot: nextSlot++, index, id, fields: createToolFields() };
      const next = retained + Buffer.byteLength(id) + 32;
      if (next > maxBytes) return slot;
      retained = next;
      if (id) byId.set(id, slot);
    } else if (!slot.id && id && retained + Buffer.byteLength(id) <= maxBytes) {
      slot.id = id;
      retained += Buffer.byteLength(id);
      byId.set(id, slot);
    }
    lastIndex = slot.index;
    if (reported !== undefined && reported !== slot.index && active?.last.index !== reported) {
      if (
        slot.moved !== undefined &&
        slot.moved !== reported &&
        byIndex.get(slot.moved)?.last === slot
      )
        byIndex.delete(slot.moved);
      slot.moved = reported;
      lastIndex = reported;
    }
    const prior = byIndex.get(lastIndex);
    const group = prior ?? { last: slot };
    if (parallel) {
      group.parallel = parallel.group(lastIndex, prior).current;
      group.parallel.push(slot);
      parallel.batch.slots.push(slot);
    }
    group.last = slot;
    if (!prior) byIndex.set(lastIndex, group);
    return slot;
  }
  return { begin, place };
}

export function createChatStreamDecoder({
  observed,
  metering,
  maxAggregate,
  sink,
  reasoningPath,
  adaptations,
}: StreamDecoderContext): StreamDecoder {
  const convert = sink !== undefined;
  const citations: UrlCitation[] = [];
  let imageIndex = 0;
  const toolSlot = createToolSlots(convert ? Infinity : maxAggregate);
  const content = createTextField();
  const reasoning = createTextField();
  const refusalField = createTextField();
  const transcript = createTextField();
  const legacyTool = createToolFields();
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
        let calls: unknown[] | undefined;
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
              observePlaintext(observed, text(sound.transcript), transcript);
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
            observePlaintext(observed, reasoningDelta, reasoning);
          }
          if (observeChatContent(observed, d.content, content)) hasSourceText = true;
          if (typeof d.refusal === "string" && d.refusal.length > 0) {
            hasSourceText = true;
            observePlaintext(observed, d.refusal, refusalField);
          }
          if (
            d.function_call &&
            typeof d.function_call === "object" &&
            !Array.isArray(d.function_call)
          ) {
            const fn = optionalObject(d.function_call);
            hasNamedTool ||= Boolean(text(fn.name).trim());
            observeToolPlaintext(observed, legacyTool, fn.name, fn.arguments);
          }
          if (Array.isArray(d.tool_calls)) calls = d.tool_calls;
        }
        if (typeof choice.finish_reason === "string" && choice.finish_reason)
          metering.observeChatFinish(choice.finish_reason);
        if (sink) {
          const delta = optionalObject(choice.delta);
          const refusal = readUpstreamRefusal(delta.refusal, adaptations);
          if (refusal)
            pushDelta({ type: "refusal", index: 0, text: refusal, textField: refusalField });
          for (const citation of readChatCitations(delta.annotations, adaptations)) {
            sink.retainCitation(citation);
            citations.push(citation);
          }
          if (reasoningDelta)
            pushDelta({ type: "reasoning", index: 0, text: reasoningDelta, textField: reasoning });
          let logprobs = readOpenAILogprobs(optionalObject(choice.logprobs).content, adaptations);
          for (const value of readChatContent(delta.content, adaptations)) {
            pushDelta({
              type: "text",
              index: 0,
              text: value,
              textField: content,
              ...(logprobs ? { logprobs } : {}),
            });
            if (value) logprobs = undefined;
          }
          const sound = optionalObject(delta.audio);
          if (text(sound.transcript)) {
            hasSourceText = true;
            observePlaintext(observed, text(sound.transcript), transcript);
            pushDelta({
              type: "text",
              index: 0,
              text: text(sound.transcript),
              textField: transcript,
            });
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
        }
        if (calls) {
          const parallel = toolSlot.begin(calls);
          for (const call of calls) {
            if (!isPlainObject(call)) continue;
            const fn = optionalObject(call.function);
            const custom = optionalObject(call.custom);
            hasNamedTool ||= Boolean(text(fn.name).trim() || text(custom.name).trim());
            const continuation =
              !(text(fn.name) || text(custom.name)) &&
              Boolean(text(fn.arguments) || text(custom.input));
            const reportedId = toolId(call.id);
            const { slot, index, fields, id } = toolSlot.place(
              reportedId,
              reportedIndex(call.index),
              continuation,
              parallel,
            );
            if (id && reportedId && reportedId !== id) adaptations.add("tool_identity");
            observeToolPlaintext(observed, fields, fn.name, fn.arguments);
            observeToolPlaintext(observed, fields, custom.name, custom.input);
            if (sink)
              pushDelta({
                type: "tool",
                index: slot,
                toolOrder: index + 1,
                text: text(fn.arguments),
                ...(id && reportedId ? { id } : {}),
                ...(fn.name ? { name: text(fn.name) } : {}),
              });
          }
        }
        if (sink) {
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
