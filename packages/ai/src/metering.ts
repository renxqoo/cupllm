import { ModelError, optionalObject } from "./values/errors.ts";
import type { HostedToolDimension, Operation } from "./values/vocabulary.ts";
import { numberLiteral } from "./protocol/wire/json.ts";
import { isConvertedInterpreterCall } from "./protocol/responses/code-interpreter.ts";
import { responsesToolLists } from "./protocol/responses/tools.ts";
import { hasValue } from "./metering-bounds.ts";
import {
  hostedToolCallLimit,
  inspectMeteredRequestSignals,
  MeteredRequestError,
  type HostedToolLimits,
} from "./metering-attrs.ts";

export {
  explicitThinkingMinOutputTokens,
  observedOutputLimit,
  resolveOutputReservationBounds,
} from "./metering-bounds.ts";
export {
  hostedToolCallLimit,
  inspectMeteredRequestSignals,
  MeteredRequestError,
  type HostedToolLimits,
  type MeteredRequestSignals,
} from "./metering-attrs.ts";

export type MeteredValidationOptions = {
  allowPricedServiceTier?: boolean;
  allowPricedHostedTools?: boolean;
  requiredServiceTier?: string;
  allowPricedAttributes?: boolean;
  requiredPricingAttributes?: Record<string, string>;
  allowedHostedTools?: ReadonlySet<HostedToolDimension>;
  hostedToolLimits?: HostedToolLimits;
  candidates?: number;
};

const candidateFields: Partial<Record<Operation, { limit: number; fields: readonly string[] }>> = {
  chat: { limit: 128, fields: ["n"] },
  completions: { limit: 128, fields: ["n", "best_of"] },
  gemini: { limit: 8, fields: ["candidateCount", "candidate_count"] },
};

function countCandidates(body: Record<string, unknown>, operation: Operation): number {
  const declared = candidateFields[operation];
  if (!declared) return 1;
  const { limit, fields } = declared;
  const sources =
    operation === "gemini"
      ? [optionalObject(body.generationConfig), optionalObject(body.generation_config)]
      : [body];
  let candidates = 1;
  for (const source of sources)
    for (const field of fields) {
      const value = source[field];
      if (!hasValue(value)) continue;
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 1 ||
        value > limit ||
        numberLiteral(source, field) !== undefined
      )
        throw new ModelError(
          400,
          "invalid_request",
          `${field} must be an integer from 1 to ${limit}`,
        );
      candidates = Math.max(candidates, value);
    }
  return candidates;
}

function reusesInterpreterContainer(body: Record<string, unknown>): boolean {
  for (const list of responsesToolLists(body)) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const tool = optionalObject(raw);
      if (tool.type !== "code_interpreter") continue;
      if (
        typeof tool.container === "string" ||
        (Array.isArray(body.input) &&
          body.input.some(
            (item) =>
              optionalObject(item).type === "code_interpreter_call" &&
              !isConvertedInterpreterCall(item),
          ))
      )
        return true;
    }
  }
  return false;
}

export function hasUnmeteredContext(body: Record<string, unknown>, operation: Operation): boolean {
  const edits =
    operation === "messages"
      ? optionalObject(body.context_management).edits
      : body.context_management;
  const compacts =
    (operation === "messages" || operation === "responses") &&
    Array.isArray(edits) &&
    edits.some((edit) => {
      const { type } = optionalObject(edit);
      return typeof type === "string" && (type === "compaction" || /^compact_\d{8}$/.test(type));
    });
  const reusesInterpreterSession = operation === "responses" && reusesInterpreterContainer(body);
  return (
    compacts ||
    reusesInterpreterSession ||
    (operation === "responses" &&
      (hasValue(body.previous_response_id) ||
        hasValue(body.conversation) ||
        hasValue(body.prompt) ||
        (Array.isArray(body.input) &&
          body.input.some((item) => optionalObject(item).type === "item_reference")))) ||
    (operation === "gemini" && (hasValue(body.cachedContent) || hasValue(body.cached_content))) ||
    (operation === "messages" && hasValue(body.container))
  );
}

export function validateMeterableContext(
  body: Record<string, unknown>,
  operation: Operation,
): void {
  if (hasUnmeteredContext(body, operation)) {
    throw new MeteredRequestError(
      "unmetered_context",
      "Server-managed context without a verifiable reservation is not supported",
    );
  }
}

export function validateMeterableRequest(
  body: Record<string, unknown>,
  operation: Operation,
): number {
  if (operation === "responses" && hasValue(body.background)) {
    if (typeof body.background !== "boolean") {
      throw new ModelError(400, "invalid_request", "background must be a boolean");
    }
    if (body.background) {
      throw new ModelError(
        422,
        "unsupported_capability",
        "Background Responses generation is not supported",
      );
    }
  }
  if (
    operation === "completions" &&
    Array.isArray(body.prompt) &&
    body.prompt.length > 1 &&
    body.prompt.some((prompt) => typeof prompt !== "number")
  )
    throw new MeteredRequestError("billing_ceiling", "Only one prompt per request is supported");
  validateMeterableContext(body, operation);
  const candidates = countCandidates(body, operation);
  if (candidates > 1 && inspectMeteredRequestSignals(body, operation).hostedTools.size > 0)
    throw new MeteredRequestError(
      "billing_ceiling",
      "Server-executed tools cannot be combined with several candidates",
    );
  return candidates;
}

export function validateMeteredRequest(
  body: Record<string, unknown>,
  operation: Operation,
  options?: MeteredValidationOptions,
): void {
  const authorized = options?.candidates ?? 1;
  if (validateMeterableRequest(body, operation) !== authorized)
    throw new MeteredRequestError(
      "billing_ceiling",
      `The provider request must ask for the authorized ${authorized} candidate(s)`,
    );
  validatePricedOptions(body, operation, options);
}

export function validatePricedOptions(
  body: Record<string, unknown>,
  operation: Operation,
  options?: MeteredValidationOptions,
): void {
  const signals = inspectMeteredRequestSignals(body, operation);
  const sentAttributes = Object.entries(signals.pricedAttributes ?? {});
  const requiredAttributes = Object.entries(options?.requiredPricingAttributes ?? {});
  if (
    options?.allowPricedAttributes !== true &&
    (sentAttributes.length !== requiredAttributes.length ||
      requiredAttributes.some(([key, value]) => value !== signals.pricedAttributes?.[key]))
  )
    throw new MeteredRequestError(
      "billing_ceiling",
      requiredAttributes.length === 0
        ? `Request options without a billing dimension are not supported: ${sentAttributes.map(([key]) => key).join(", ")}`
        : "Provider request cannot preserve the priced options",
    );
  if (
    options?.requiredServiceTier !== undefined &&
    (signals.hasInvalidServiceTier || options.requiredServiceTier !== signals.serviceTier)
  ) {
    throw new ModelError(
      422,
      "conversion_loss",
      "Provider request cannot preserve the priced service_tier",
    );
  }
  const serviceTierAllowed =
    !signals.serviceTier ||
    options?.allowPricedServiceTier === true ||
    options?.requiredServiceTier === signals.serviceTier;
  if (signals.hasInvalidServiceTier || !serviceTierAllowed) {
    throw new MeteredRequestError(
      "billing_ceiling",
      "Non-default service_tier without a billing dimension is not supported",
    );
  }

  const hostedToolsAllowed =
    signals.hostedTools.size === 0 ||
    options?.allowPricedHostedTools === true ||
    (options?.allowedHostedTools !== undefined &&
      [...signals.hostedTools].every((tool) => options.allowedHostedTools!.has(tool)));
  if (signals.hasUnknownServerTool || !hostedToolsAllowed) {
    throw new MeteredRequestError(
      "unmetered_tool",
      "Server-executed tools without a billing dimension are not supported",
    );
  }
  if (options?.allowedHostedTools) {
    for (const dimension of options.allowedHostedTools) {
      const cap = hostedToolCallLimit(options.hostedToolLimits, dimension);
      const sentCap = hostedToolCallLimit(signals.hostedToolLimits, dimension);
      if (!signals.hostedTools.has(dimension) || cap !== sentCap) {
        throw new ModelError(
          422,
          "conversion_loss",
          "Provider request cannot preserve hosted tool authorization",
        );
      }
    }
    const total = options.hostedToolLimits?.total;
    if (total !== undefined) {
      const sentTotal =
        signals.hostedToolLimits?.total ??
        [...signals.hostedTools].reduce(
          (sum, dimension) =>
            sum + (hostedToolCallLimit(signals.hostedToolLimits, dimension) ?? Infinity),
          0,
        );
      if (sentTotal !== total) {
        throw new ModelError(
          422,
          "conversion_loss",
          "Provider request cannot preserve the total hosted tool limit",
        );
      }
    }
  }
}
