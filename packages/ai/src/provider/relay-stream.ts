import { ModelError } from "../values/errors.ts";
import type { Operation, UsageDialect } from "../values/vocabulary.ts";
import { splitCandidates } from "../protocol/wire/candidates.ts";
import {
  hasChoiceFinishReason,
  isNamedStreamFailure,
  reportsError,
} from "../protocol/wire/finish.ts";
import {
  emptyPlaintextStats,
  observeCompletionsPlaintext,
  type PlaintextStats,
} from "../protocol/usage/plaintext.ts";
import { isStreamEnd, type SSEEvent } from "../protocol/wire/sse.ts";
import {
  evaluateErrorRules,
  classifyProviderResponseError,
  matchesMediaStreamTerminal,
  type MatchedProviderError,
  UpstreamStreamError,
} from "./declarative.ts";
import { createProviderMediaStream } from "./media.ts";
import type { Adaptations, OutputAdaptation } from "../protocol/ir/adaptations.ts";
import { parseProviderSseObject } from "../protocol/convert/stream.ts";
import { safeProviderIdentifier } from "./response-observation.ts";
import type { MergedProviderOverrides } from "./request-config.ts";

export type RelayedFrame = {
  parsed: Record<string, unknown> | undefined;
  hold: boolean;
  skip: boolean;
  businessOutput: boolean;
};

export function createProviderRelayStream(
  operation: Operation,
  usageDialect: UsageDialect,
  overrides: MergedProviderOverrides,
  upstreamStatus: number,
  candidates = 1,
  observeResponse?: (
    body: Record<string, unknown> | undefined,
    event: string,
    error?: MatchedProviderError,
  ) => void,
) {
  const media = createProviderMediaStream(operation, usageDialect, overrides);
  const { error_rules: errorRules, media_stream_terminal: mediaTerminal } = overrides;
  const outputStats: PlaintextStats = emptyPlaintextStats();
  let terminal = false;
  let terminalEvent: string | undefined;
  let holding = false;
  const seen = new Set<number>();
  const finished = new Set<number>();
  const adaptations: Adaptations = new Set();
  let sawDone = false;
  let failedFrame: Record<string, unknown> | undefined;

  function parseFrame(event: SSEEvent): Record<string, unknown> | undefined {
    const parsed = parseProviderSseObject(event);
    if (!parsed && !isNamedStreamFailure(event.event)) return undefined;
    const providerError =
      evaluateErrorRules(upstreamStatus, parsed, errorRules) ??
      classifyProviderResponseError(upstreamStatus, parsed, event.event);
    observeResponse?.(parsed, event.event, providerError ?? undefined);
    if (
      !parsed ||
      providerError ||
      isNamedStreamFailure(event.event) ||
      isNamedStreamFailure(parsed.type) ||
      reportsError(parsed.error)
    ) {
      failedFrame = parsed;
      if (providerError)
        throw new UpstreamStreamError(providerError, "Upstream reported a media stream error");
      throw new ModelError(502, "upstream_stream_error", "Upstream reported a media stream error");
    }
    return parsed;
  }

  function answered(): boolean {
    return terminal || (finished.size >= candidates && finished.size === seen.size);
  }

  function reportsFailure(event: SSEEvent): boolean {
    if (isNamedStreamFailure(event.event)) return true;
    const body = event.data ? parseProviderSseObject(event) : undefined;
    return body !== undefined && (isNamedStreamFailure(body.type) || reportsError(body.error));
  }

  return {
    media,
    outputStats,
    get terminal() {
      return terminal;
    },
    get terminalEvent() {
      return terminalEvent;
    },
    get failedFrame() {
      return failedFrame;
    },
    observe(event: SSEEvent): RelayedFrame {
      if (event.repaired) adaptations.add("repaired_event");
      if (sawDone || (answered() && reportsFailure(event))) {
        if (event.data) adaptations.add("trailing_event");
        return { parsed: undefined, hold: true, businessOutput: false, skip: true };
      }
      if (isNamedStreamFailure(event.event) && !event.data.trimStart().startsWith("{")) {
        observeResponse?.(undefined, event.event);
        throw new ModelError(
          502,
          "upstream_stream_error",
          "Upstream reported a media stream error",
        );
      }
      const namedTerminal = matchesMediaStreamTerminal(mediaTerminal, event.event);
      let parsed: Record<string, unknown> | undefined;
      if (isStreamEnd(event)) {
        observeResponse?.(undefined, "[DONE]");
        if (operation !== "completions" || outputStats.chunks > 0 || finished.size > 0) {
          terminal = true;
        }
        sawDone = true;
      } else if (event.data && (!namedTerminal || event.data.trimStart().startsWith("{"))) {
        parsed = parseFrame(event);
        if (!parsed && !namedTerminal) {
          adaptations.add("unreadable_event");
          return { parsed: undefined, hold: holding, businessOutput: false, skip: true };
        }
      }
      const before = outputStats.chunks;
      if (parsed && operation === "completions") observeCompletionsPlaintext(outputStats, parsed);
      const { completed, imageResult, businessOutput } = media.observe(event, parsed);
      terminal ||= completed;
      if (completed)
        terminalEvent ??= safeProviderIdentifier(
          namedTerminal || event.event !== "message" ? event.event : parsed?.type,
        );
      if (parsed && operation === "completions")
        for (const { index, body } of splitCandidates(parsed, operation)) {
          seen.add(index);
          if (hasChoiceFinishReason(body)) finished.add(index);
        }
      holding ||= terminal || imageResult || finished.size >= candidates;
      return {
        parsed,
        hold: holding,
        businessOutput: businessOutput || outputStats.chunks > before,
        skip: false,
      };
    },
    missingEnd(): SSEEvent[] {
      if (operation !== "completions" || sawDone) return [];
      return [{ event: "message", data: "[DONE]", id: "", wire: "data: [DONE]\n\n" }];
    },
    get adaptations(): ReadonlySet<OutputAdaptation> {
      return adaptations;
    },
    assertComplete(): void {
      if (!terminal && answered()) {
        adaptations.add("missing_end");
        terminal = true;
      }
      if (
        operation === "completions" &&
        outputStats.chunks > 0 &&
        media.usage?.output_tokens === "0"
      ) {
        media.discardOutputUsage(
          new ModelError(
            502,
            "usage_alias_conflict",
            "Final zero usage conflicts with streamed output",
          ),
        );
      }
      if (!terminal) {
        throw new ModelError(
          502,
          "stream_interrupted",
          "Media stream ended without a complete terminal event",
        );
      }
    },
  };
}
