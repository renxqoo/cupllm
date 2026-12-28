import { usesBridgedChatTools } from "../protocol/chat/client-tools.ts";
import { encodeRequest } from "../protocol/convert/request.ts";
import { decodeRequest } from "../protocol/convert/request.ts";
import { readGeminiGenerationConfig } from "../protocol/gemini/fields.ts";
import {
  type ConversionMode,
  type EncodeRequestOptions,
  type ThinkingDisplay,
  type ToolNames,
} from "../protocol/ir/request.ts";
import { removeBlockedSampling, validateRequestPolicy } from "../protocol/policy/parameters.ts";
import { type ToolBindings } from "../protocol/ir/request.ts";
import { clearExactProperty, copyExact } from "../protocol/wire/json.ts";
import { prepareProviderBinaryRequest } from "./binary-response.ts";
import {
  backfillMissingReasoningOnToolTurns,
  resolveMessagesCompatibility,
  stripCustomToolType,
} from "./compatibility.ts";
import { type ProviderModelProfile, type RequestPolicy } from "./config.ts";
import { applyBodyTransforms, getAtPath } from "./declarative.ts";
import { removeForeignHistory } from "../protocol/native/foreign-history.ts";
import { applyRequestParameterAliases, captureAliasedParameters } from "./request-aliases.ts";
import { type MergedProviderOverrides } from "./request-config.ts";
import { applyProviderRequestRules } from "./request-rules.ts";
import {
  isUnset,
  rejectGeminiField,
  supportsExplicitThinkingOff,
  type ParameterPreservation,
} from "./request-validation.ts";
import { type DeclarativeProvider } from "./resolved.ts";
import { ModelError, optionalObject } from "../values/errors.ts";
import { isConversationalOperation, type Operation, type Protocol } from "../values/vocabulary.ts";

function capCompletionOutput(body: Record<string, unknown>, bound: number): void {
  const requested = body.max_tokens;
  body.max_tokens =
    typeof requested === "number" && Number.isSafeInteger(requested) && requested > 0
      ? Math.min(requested, bound)
      : bound;
  clearExactProperty(body, "max_tokens");
}

function chatOutputField(body: Record<string, unknown>) {
  return !isUnset(body.max_tokens) && isUnset(body.max_completion_tokens)
    ? "max_tokens"
    : "max_completion_tokens";
}

function geminiOutputField(body: Record<string, unknown>) {
  const config = readGeminiGenerationConfig(body, rejectGeminiField);
  const usesSnake = config === body.generation_config;
  const configKey = usesSnake ? "generation_config" : "generationConfig";
  const fieldKey =
    usesSnake || (!isUnset(config.max_output_tokens) && isUnset(config.maxOutputTokens))
      ? "max_output_tokens"
      : "maxOutputTokens";
  return { config, usesSnake, configKey, fieldKey };
}

export function capKnownOutput(
  body: Record<string, unknown>,
  protocol: Protocol,
  bound: number,
): void {
  const cap = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ? Math.min(value, bound)
      : bound;
  if (protocol === "chat") {
    const name = chatOutputField(body);
    const otherName = name === "max_tokens" ? "max_completion_tokens" : "max_tokens";
    body[name] = cap(body[name] ?? body.max_tokens);
    delete body[otherName];
    clearExactProperty(body, name);
    clearExactProperty(body, otherName);
  } else if (protocol === "responses") {
    body.max_output_tokens = cap(body.max_output_tokens);
    clearExactProperty(body, "max_output_tokens");
  } else if (protocol === "messages") {
    body.max_tokens = cap(body.max_tokens);
    clearExactProperty(body, "max_tokens");
  } else {
    const { config, usesSnake, configKey, fieldKey } = geminiOutputField(body);
    const otherFieldKey =
      fieldKey === "max_output_tokens" ? "maxOutputTokens" : "max_output_tokens";
    const nextConfig: Record<string, unknown> = {
      ...config,
      [fieldKey]: cap(config[fieldKey] ?? config[otherFieldKey]),
    };
    delete nextConfig[otherFieldKey];
    body[configKey] = copyExact(config, nextConfig);
    delete body[usesSnake ? "generationConfig" : "generation_config"];
    clearExactProperty(body[configKey] as object, fieldKey);
  }
}

export function normalizeProviderRequestParameters(
  resolved: DeclarativeProvider,
  profile: ProviderModelProfile | undefined,
  operation: Operation,
  upstreamProtocol: Protocol | null,
  body: Record<string, unknown>,
  policy?: RequestPolicy,
) {
  if (!isConversationalOperation(operation)) return;
  const rules = profile?.request_aliases?.[operation];
  if (!rules?.length) return;
  if (!upstreamProtocol || resolved.config.base_dialect === "passthrough") {
    throw new ModelError(
      422,
      "unsupported_capability",
      "Provider does not use shared request parameter aliases",
    );
  }
  const normalized = applyRequestParameterAliases(body, rules);
  if (!normalized.aliases.length) return;
  if (policy) {
    validateRequestPolicy(body, policy);
    validateRequestPolicy(normalized.body, policy);
    if (normalized.canonicalPolicyFields)
      validateRequestPolicy(normalized.canonicalPolicyFields, policy);
  }
  const reasoning = profile?.reasoning_by_protocol?.[upstreamProtocol] ?? profile?.reasoning;
  if (normalized.reasoningOff && !supportsExplicitThinkingOff(reasoning, upstreamProtocol)) {
    throw new ModelError(
      422,
      "unsupported_capability",
      "Target model cannot accept explicit thinking disable",
    );
  }
  return normalized;
}

export function prepareProviderPayload(options: {
  resolved: DeclarativeProvider;
  merged: MergedProviderOverrides;
  operation: Operation;
  upstreamProtocol: Protocol | null;
  upstreamModel: string;
  clientBody: Record<string, unknown>;
  isStream: boolean;
  outputBound?: number;
  conversionMode?: ConversionMode;
  requestPolicy?: RequestPolicy;
  projectPricingInput?: boolean;
  canMutateClientBody?: boolean;
  onFieldDropped?: (source: Protocol, target: Protocol, field: string) => void;
  onFieldRejected?: (source: Protocol, target: Protocol, field: string) => void;
}): {
  payload: Record<string, unknown>;
  ruleHeaders?: Record<string, string>;
  pricingInput?: Record<string, unknown>;
  droppedFields: string[];
  eagerInputTools?: ReadonlySet<string>;
  toolBindings?: ToolBindings;
  toolNames?: ToolNames;
  thinkingDisplay?: ThinkingDisplay;
  audioFormat?: string;
  aliases?: { source: string; target: string }[];
  preservation?: ParameterPreservation;
} {
  const { resolved, merged, operation, upstreamProtocol, upstreamModel, isStream } = options;
  const droppedFields: string[] = [];
  let eagerInputTools: Set<string> | undefined;
  let toolBindings: ToolBindings | undefined;
  let toolNames: ToolNames | undefined;
  let thinkingDisplay: ThinkingDisplay | undefined;
  let audioFormat: string | undefined;
  let payload: Record<string, unknown>;
  let ruleHeaders: Record<string, string> | undefined;
  const profile = merged.modelProfile;
  const reasoningProfile =
    (upstreamProtocol && profile?.reasoning_by_protocol?.[upstreamProtocol]) || profile?.reasoning;
  const normalizedParameters = normalizeProviderRequestParameters(
    resolved,
    profile,
    operation,
    upstreamProtocol,
    options.clientBody,
    options.requestPolicy,
  );
  const clientBody = normalizedParameters?.body ?? options.clientBody;
  const streamMessageTools =
    isStream &&
    operation === "messages" &&
    (upstreamProtocol === "responses" || upstreamProtocol === "chat");
  const needsOriginalClientBody =
    merged.binary_response?.operation === operation ||
    Boolean(
      merged.requestRules?.some(
        (rule) =>
          Boolean(rule.body_transforms?.length) &&
          (rule.operation === undefined || rule.operation === operation) &&
          (rule.upstreamModel === undefined || rule.upstreamModel === upstreamModel),
      ),
    );
  let reasoningOff = normalizedParameters?.reasoningOff ?? false;
  if (isConversationalOperation(operation) && upstreamProtocol) {
    const bridgesTools =
      merged.function_tools_only === true &&
      operation === "chat" &&
      usesBridgedChatTools(clientBody);
    if (operation === upstreamProtocol && !bridgesTools) {
      payload =
        options.canMutateClientBody && !needsOriginalClientBody
          ? clientBody
          : copyExact(clientBody, { ...clientBody });
      for (const field of removeForeignHistory(payload, upstreamProtocol, {
        signedThinking: merged.requires_signed_thinking === true,
      })) {
        droppedFields.push(field);
        options.onFieldDropped?.(operation, upstreamProtocol, field);
      }
    } else {
      const conversion: EncodeRequestOptions = {
        mode: options.conversionMode ?? "strict",
        droppedFields,
      };
      const { onFieldDropped, onFieldRejected, outputBound } = options;
      if (onFieldDropped)
        conversion.onFieldDropped = (field, metricField) =>
          onFieldDropped(operation, upstreamProtocol, metricField ?? field);
      if (onFieldRejected)
        conversion.onFieldRejected = (field) => onFieldRejected(operation, upstreamProtocol, field);
      if (reasoningProfile) conversion.reasoningProfile = reasoningProfile;
      const audioFormats =
        upstreamProtocol === "messages"
          ? undefined
          : profile?.input_audio_formats?.[upstreamProtocol];
      if (audioFormats) conversion.audioInputFormats = audioFormats;
      const documentInput = profile?.input_documents?.[upstreamProtocol];
      if (documentInput) conversion.documentInput = documentInput;
      const videoInput =
        upstreamProtocol === "chat" || upstreamProtocol === "gemini"
          ? profile?.input_videos?.[upstreamProtocol]
          : undefined;
      if (videoInput) conversion.videoInput = videoInput;
      if (outputBound !== undefined) conversion.defaultMaxTokens = outputBound;
      if (resolved.config.reasoning_field) {
        conversion.reasoningField = resolved.config.reasoning_field;
      }
      const messagesCompat =
        operation === "messages" &&
        upstreamProtocol === "chat" &&
        merged.messages_compat &&
        merged.chatReasoningPath?.length === 1
          ? resolveMessagesCompatibility(clientBody, merged.messages_compat)
          : undefined;
      const normalized = decodeRequest(
        clientBody,
        operation,
        messagesCompat ? { ...conversion, ...messagesCompat } : conversion,
      );
      normalized.stream = isStream;
      toolBindings = normalized.toolBindings;
      conversion.onToolNames = (names) => (toolNames = names);
      payload = encodeRequest(normalized, upstreamProtocol, upstreamModel, conversion);
      if (conversion.mode === "compat")
        for (const field of removeBlockedSampling(payload, upstreamProtocol, profile)) {
          if (droppedFields.includes(field)) continue;
          droppedFields.push(field);
          conversion.onFieldDropped?.(field);
        }
      if (
        upstreamProtocol === "chat" &&
        reasoningProfile?.kind === "effort" &&
        reasoningProfile.chat_disable_via &&
        optionalObject(payload.thinking).type === "disabled"
      ) {
        reasoningOff = true;
      }
      thinkingDisplay = normalized.thinkingDisplay;
      audioFormat = normalized.audioOutput?.format;
      if (streamMessageTools) {
        for (const tool of normalized.tools) {
          if (tool.eagerInputStreaming) (eagerInputTools ??= new Set()).add(tool.name);
        }
      }
    }
  } else {
    payload =
      options.canMutateClientBody && !needsOriginalClientBody
        ? clientBody
        : copyExact(clientBody, { ...clientBody });
  }

  if (
    upstreamProtocol === "chat" &&
    reasoningProfile?.kind === "effort" &&
    reasoningProfile.chat_disable_via &&
    payload.reasoning_effort === "none"
  ) {
    const original = payload.thinking;
    if (
      !isUnset(original) &&
      (Object.keys(optionalObject(original)).length !== 1 ||
        optionalObject(original).type !== "disabled")
    ) {
      throw new ModelError(400, "invalid_request", "Conflicting request parameter thinking");
    }
    delete payload.reasoning_effort;
    payload.thinking = { type: "disabled" };
    reasoningOff = true;
  }
  const aliasedValues =
    normalizedParameters && upstreamProtocol
      ? captureAliasedParameters(payload, upstreamProtocol, normalizedParameters.aliases)
      : undefined;
  const hasTransforms = merged.request_transforms.length > 0;
  const protocol = upstreamProtocol ?? (isConversationalOperation(operation) ? operation : null);
  let outputCapped = false;
  const ensureOutputCap = (target: Protocol | null) => {
    if (outputCapped || options.outputBound === undefined || !target) return;
    capKnownOutput(payload, target, options.outputBound);
    outputCapped = true;
  };
  const requestUsage = resolved.config.include_stream_usage_option;
  if (isStream && upstreamProtocol === "chat" && (requestUsage ?? operation !== upstreamProtocol)) {
    payload.stream_options = { ...optionalObject(payload.stream_options), include_usage: true };
  }
  const cfg = resolved.config;
  if (cfg.model_field === null) {
    delete payload.model;
  } else {
    const modelField = cfg.model_field ?? "model";
    payload[modelField] = upstreamModel;
    if (modelField !== "model") delete payload.model;
  }
  if (cfg.stream_field === null) {
    delete payload.stream;
  } else if (typeof cfg.stream_field === "string" && cfg.stream_field !== "stream") {
    payload[cfg.stream_field] = isStream;
    delete payload.stream;
  }
  if (hasTransforms) {
    ensureOutputCap(protocol);
    payload = applyBodyTransforms(payload, merged.request_transforms);
    outputCapped = false;
  }
  if (merged.backfill_missing_reasoning_on_tool_turns) {
    backfillMissingReasoningOnToolTurns(payload, upstreamProtocol, cfg.reasoning_field);
  }
  if (merged.strip_custom_tool_type) {
    stripCustomToolType(payload, upstreamProtocol);
  }
  if (merged.binary_response) {
    prepareProviderBinaryRequest(merged.binary_response, operation, clientBody, payload);
  }
  if (merged.requestRules) {
    ensureOutputCap(protocol);
    const result = applyProviderRequestRules(
      payload,
      merged.requestRules,
      operation,
      upstreamModel,
    );
    if (merged.binary_response && result.payload !== payload) {
      prepareProviderBinaryRequest(merged.binary_response, operation, clientBody, result.payload);
    }
    if (
      result.payload !== payload &&
      ["model", cfg.model_field ?? "model", "stream", cfg.stream_field ?? "stream"].some(
        (field) => result.payload[field] !== payload[field],
      )
    )
      throw new ModelError(
        422,
        "conversion_loss",
        "A conditional provider rule changed the model or stream binding",
      );
    if (result.payload !== payload) outputCapped = false;
    payload = result.payload;
    ruleHeaders = result.headers;
  }

  ensureOutputCap(upstreamProtocol ?? (!hasTransforms && !merged.requestRules ? protocol : null));
  if (options.outputBound !== undefined && operation === "completions") {
    capCompletionOutput(payload, options.outputBound);
  }
  let pricingInput: Record<string, unknown> | undefined;
  if (options.projectPricingInput) {
    pricingInput = payload;
    if (merged.pricing_attribute_paths) {
      const projected: Record<string, unknown> = {};
      for (const [attr, path] of Object.entries(merged.pricing_attribute_paths)) {
        const value = getAtPath(payload, path);
        if (value !== undefined) projected[attr] = value;
      }
      pricingInput = { ...pricingInput, ...projected };
    }
  }
  return {
    payload,
    ...(ruleHeaders && { ruleHeaders }),
    ...(pricingInput && { pricingInput }),
    droppedFields,
    ...(eagerInputTools && { eagerInputTools }),
    ...(toolBindings && { toolBindings }),
    ...(toolNames && { toolNames }),
    ...(thinkingDisplay && { thinkingDisplay }),
    ...(audioFormat && { audioFormat }),
    ...(normalizedParameters && { aliases: normalizedParameters.aliases }),
    ...((reasoningOff || aliasedValues) && {
      preservation: {
        ...(reasoningOff && { reasoningOff: true }),
        ...(aliasedValues && { aliases: aliasedValues }),
      },
    }),
  };
}
