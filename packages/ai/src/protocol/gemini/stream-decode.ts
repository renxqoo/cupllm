import { readFinish } from "../ir/finish.ts";
import { geminiFinishes } from "./finish.ts";
import type { StreamDecoder, StreamDecoderContext, StreamNonTextOutput } from "../ir/stream.ts";
import { signedGeminiCallId } from "./call-id.ts";
import { readGrounding } from "./grounding.ts";
import { GeminiCodeRuns } from "./code-execution.ts";
import { readGeminiLogprobs } from "./logprobs.ts";
import { isGeminiThoughtMetadata, readGeminiAudio, readGeminiImage } from "./response.ts";
import type { CodeRun } from "../ir/output-details.ts";
import { newCallId, type Completion } from "../ir/response.ts";
import { geminiMediaKind } from "../usage/modalities.ts";
import { observePlaintext } from "../usage/plaintext.ts";
import { blockedPrompt, hasConversationCompletion } from "../wire/finish.ts";
import { stringifyExact } from "../wire/json.ts";
import { ModelError, optionalObject, providerObject as object, text } from "../../values/errors.ts";

export function createGeminiStreamDecoder({
  candidate: expected,
  sink,
  maxAggregate,
  observed,
}: StreamDecoderContext): StreamDecoder {
  const convert = sink !== undefined;
  let calls: Map<string, { args: string; name: string; signature?: string }> | undefined;
  let retainedCallBytes = 0;
  let answer = "";
  let grounding: unknown;
  const searches = new Set<string>();
  const runs = new GeminiCodeRuns();
  let detailIndex = 0;
  return {
    citations: () => (grounding ? readGrounding(grounding, answer).citations : undefined),
    decode(_event, body, _rawType, _trackSourceContent, pushDelta) {
      const terminal = hasConversationCompletion("gemini", body);
      const pushRun = (code: CodeRun) =>
        pushDelta({ type: "code", index: detailIndex++, text: "", code });
      let finish: Completion["finish"] | undefined = blockedPrompt(body)
        ? "content_filter"
        : undefined;
      let hasSourceText = false;
      let hasNamedTool = false;
      let nonTextOutput: StreamNonTextOutput | undefined;
      let addsThought = false;
      const candidates = Array.isArray(body.candidates) ? body.candidates : [];
      if (convert && candidates.length > 1)
        throw new ModelError(502, "conversion_loss", "Multiple candidates cannot be converted");
      for (const raw of candidates) {
        const candidate = object(raw);
        if (Number(candidate.index ?? expected) !== expected) {
          throw new ModelError(502, "invalid_upstream", "Candidate index exceeds requested count");
        }
        const content = optionalObject(candidate.content);
        let logprobs = convert ? readGeminiLogprobs(candidate.logprobsResult) : undefined;
        if (Array.isArray(content.parts))
          for (let index = 0; index < content.parts.length; index++) {
            const part = object(content.parts[index]);
            if (part.thought === true && typeof part.text === "string") {
              if (part.text.length > 0) {
                addsThought = true;
                observePlaintext(observed, part.text);
              }
              pushDelta({ type: "reasoning", index: 0, text: part.text });
              continue;
            }
            if (typeof part.text === "string") {
              if (part.text.length > 0) {
                hasSourceText = true;
                observePlaintext(observed, part.text);
              }
              if (convert && answer.length + part.text.length <= maxAggregate) answer += part.text;
              pushDelta({
                type: "text",
                index: 0,
                text: part.text,
                ...(logprobs ? { logprobs } : {}),
              });
              if (part.text) logprobs = undefined;
            } else if (part.functionCall) {
              const call = object(part.functionCall);
              const args = stringifyExact(call.args ?? {});
              const known = (calls ??= new Map());
              const nativeId = text(call.id);
              const callName = text(call.name);
              if (!callName.trim() && !convert) continue;
              const signature = text(part.thoughtSignature ?? part.thought_signature);
              const candidateIndex = Number(candidate.index ?? 0);
              const identity = nativeId
                ? JSON.stringify([candidateIndex, nativeId])
                : JSON.stringify([candidateIndex, index, callName, args, signature]);
              const prior = known.get(identity);
              if (prior) {
                if (
                  prior.args !== args ||
                  prior.name !== callName ||
                  (convert && signature && prior.signature !== signature)
                )
                  throw new ModelError(
                    502,
                    "conversion_loss",
                    "Cannot preserve changing Gemini tool snapshots",
                  );
                continue;
              }
              const id = nativeId || newCallId();
              const callIndex = known.size + 1;
              retainedCallBytes +=
                Buffer.byteLength(identity) +
                Buffer.byteLength(args) +
                Buffer.byteLength(callName) +
                Buffer.byteLength(signature);
              if (retainedCallBytes > maxAggregate)
                throw new ModelError(
                  502,
                  "conversion_limit",
                  "Gemini tool snapshot aggregate exceeds limit",
                );
              known.set(identity, { args, name: callName, ...(signature ? { signature } : {}) });
              hasNamedTool ||= Boolean(callName.trim());
              observePlaintext(observed, callName);
              observePlaintext(observed, args);
              pushDelta({
                type: "tool",
                index: callIndex,
                text: args,
                id: convert ? (signedGeminiCallId(nativeId, signature) ?? id) : id,
                name: callName,
              });
            } else if (isGeminiThoughtMetadata(part)) {
              continue;
            } else {
              const kind = geminiMediaKind(part);
              if (kind) (nonTextOutput ??= {})[kind] = true;
              if (!convert) continue;
              const finished = runs.read(part);
              const image = finished ? undefined : readGeminiImage(part);
              const audio = finished || image ? undefined : readGeminiAudio(part);
              if (finished) finished.forEach(pushRun);
              else if (image) pushDelta({ type: "image", index: detailIndex++, text: "", image });
              else if (audio) pushDelta({ type: "audio", index: 0, text: "", audio });
              else throw new ModelError(502, "conversion_loss", "Unsupported Gemini stream part");
            }
          }
        if (convert && candidate.groundingMetadata) {
          grounding = candidate.groundingMetadata;
          for (const query of readGrounding({ ...object(grounding), groundingSupports: [] }, "")
            .queries) {
            if (searches.has(query)) continue;
            pushDelta({
              type: "search",
              index: searches.size,
              text: "",
              id: crypto.randomUUID(),
              query,
            });
            searches.add(query);
          }
        }
        if (candidate.finishReason && convert)
          finish = readFinish(candidate.finishReason, geminiFinishes) ?? finish;
      }
      if (terminal) runs.unanswered().forEach(pushRun);
      return {
        terminal,
        hasSourceText,
        hasNamedTool,
        ...(nonTextOutput && { nonTextOutput }),
        addsThought,
        finish,
      };
    },
  };
}
