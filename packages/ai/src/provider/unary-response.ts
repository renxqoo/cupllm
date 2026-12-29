import { type PreparedUpstreamRequest } from "../payload.ts";
import { decodeResponse, encodeResponse } from "../protocol/convert/response.ts";
import {
  assertSuccessfulResponse,
  dropEmptyError,
  normalizeSameProtocolUnaryResponse,
} from "../protocol/native/unary.ts";
import {
  hasGeneratedResponseOutput,
  hasNonTextResponseOutput,
  isReviewedOperation,
} from "../protocol/review/response.ts";
import { CandidateSlots, placeCandidates } from "../protocol/wire/candidates.ts";
import type { Adaptations, OutputAdaptation } from "../protocol/ir/adaptations.ts";
import { retainInputEvidence } from "../protocol/usage/input.ts";
import {
  attemptUsage,
  isUsageConflict,
  preferReliableUsage,
  recoverUsage,
} from "../protocol/usage/recover.ts";
import {
  completeFinalTokenUsage,
  extractFinalUsage,
  providerUsageTotal,
  usageTotalConflict,
  usageTotalConflicts,
} from "../protocol/usage/usage.ts";
import { decodeProviderBinaryResponse } from "./binary-response.ts";
import {
  applyResponseTransforms,
  classifyProviderResponseError,
  evaluateErrorRules,
  mergeUsageWithAliases,
  type MatchedProviderError,
} from "./declarative.ts";
import { ModelError } from "../values/errors.ts";
import { isConversationalOperation, type Operation, type Usage } from "../values/vocabulary.ts";

type Inspection = { error: MatchedProviderError | null };

export function inspectProviderUnaryResponse(
  prepared: PreparedUpstreamRequest,
  raw: {
    status: number;
    headers?: Record<string, string> | Headers | undefined;
    body: Record<string, unknown>;
  },
): Inspection {
  const error =
    evaluateErrorRules(raw.status, raw.body, prepared.mergedOverrides.error_rules) ??
    classifyProviderResponseError(raw.status, raw.body);
  return { error };
}

export function createProviderUnaryBody(
  prepared: PreparedUpstreamRequest,
  rawBody: Record<string, unknown>,
  clientBody: Record<string, unknown>,
) {
  const {
    response_transforms: transforms,
    usage_aliases: aliases,
    usage_cache_partition: cachePartition,
    chatReasoningPath,
  } = prepared.mergedOverrides;
  const { upstreamProtocol, usageDialect, thinkingDisplay } = prepared;
  const adaptedBody =
    transforms.length === 0 ? rawBody : applyResponseTransforms(rawBody, transforms);
  let usageConflict: ModelError | undefined;
  let cachedHasNonText: boolean | undefined;
  const adaptations: Adaptations = new Set();
  function readReportedUsage(): Usage | undefined {
    const usage =
      usageDialect === "custom"
        ? undefined
        : extractFinalUsage(adaptedBody, usageDialect, cachePartition, aliases.length === 0);
    if (aliases.length === 0) return usage;
    const total = providerUsageTotal(adaptedBody, usageDialect);
    const completed = completeFinalTokenUsage(
      mergeUsageWithAliases(usage, adaptedBody, aliases),
      total,
      usageDialect,
    );
    if (usageTotalConflicts(completed, total)) throw usageTotalConflict(usageDialect);
    return completed;
  }
  return {
    adaptedBody,
    get hasNonTextOutput(): boolean {
      cachedHasNonText ??= upstreamProtocol
        ? hasNonTextResponseOutput(adaptedBody, upstreamProtocol, chatReasoningPath)
        : false;
      return cachedHasNonText;
    },
    get adaptations(): ReadonlySet<OutputAdaptation> {
      return adaptations;
    },
    get usageConflict(): ModelError | undefined {
      return usageConflict;
    },
    readUsage(operation: Operation): Usage | undefined {
      let usage: Usage | undefined;
      try {
        usage = readReportedUsage();
      } catch (error) {
        if (!isUsageConflict(error)) throw error;
        usageConflict = error;
        usage = preferReliableUsage(
          attemptUsage(() => mergeUsageWithAliases(undefined, adaptedBody, aliases)),
          recoverUsage(adaptedBody, usageDialect, undefined, cachePartition),
        );
      }
      if (
        usage?.output_tokens === "0" &&
        isReviewedOperation(operation) &&
        hasGeneratedResponseOutput(
          adaptedBody,
          upstreamProtocol ?? operation,
          chatReasoningPath,
          usage,
        )
      ) {
        usageConflict ??= new ModelError(
          502,
          "usage_alias_conflict",
          "Final zero usage conflicts with response content",
        );
        const { output_tokens: _output, ...reliable } = usage;
        return retainInputEvidence(usage, reliable);
      }
      return usage;
    },
    render(operation: Operation, model: string, usage: Usage | undefined) {
      let body: Record<string, unknown>;
      let modified = transforms.length > 0;
      if (
        isConversationalOperation(operation) &&
        upstreamProtocol &&
        (upstreamProtocol !== operation || prepared.toolBindings)
      ) {
        const completion = decodeResponse(
          adaptedBody,
          upstreamProtocol,
          usageDialect,
          usage ?? null,
          chatReasoningPath,
          thinkingDisplay,
          prepared.candidates,
          adaptations,
        );
        if (prepared.toolNames)
          for (const part of [completion, ...(completion.alternatives ?? [])].flatMap(
            (candidate) => candidate.parts,
          ))
            if (part.type === "call") part.name = prepared.toolNames.get(part.name) ?? part.name;
        body = encodeResponse(
          completion,
          operation,
          model,
          undefined,
          prepared.toolBindings,
          prepared.audioFormat,
          adaptations,
        );
        modified = true;
      } else {
        if (isReviewedOperation(operation))
          assertSuccessfulResponse(adaptedBody, operation, chatReasoningPath, true);
        const placed = placeCandidates(
          adaptedBody,
          operation,
          new CandidateSlots(operation === "completions" ? undefined : (prepared.candidates ?? 1)),
          true,
        );
        body = placed.body;
        if (placed.changed) adaptations.add("candidate_index");
        modified = dropEmptyError(body, operation) || placed.changed || modified;
        if (typeof body.model === "string" && body.model !== model) {
          body.model = model;
          modified = true;
        }
        if (normalizeSameProtocolUnaryResponse(operation, body)) {
          modified = true;
        }
      }
      const binaryResponse = decodeProviderBinaryResponse(
        prepared.mergedOverrides.binary_response,
        operation,
        clientBody,
        body,
      );
      return { body, modified, binaryResponse };
    },
  };
}
