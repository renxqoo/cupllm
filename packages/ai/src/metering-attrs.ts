import { ModelError, optionalObject } from "./values/errors.ts";
import {
  isConversationalOperation,
  isImageOperation,
  type AttrValue,
  type HostedToolDimension,
  type Operation,
} from "./values/vocabulary.ts";
import {
  isClientToolSearch,
  isResponsesNamespace,
  responsesToolLists,
} from "./protocol/responses/tools.ts";
import { hostedToolDimension } from "./protocol/usage/hosted-tools.ts";
import { hasValue } from "./metering-bounds.ts";

const clientMessageTools = /^(?:custom|(?:bash|text_editor|computer|memory)_\d{8})$/;
const clientResponseTools = new Set([
  "function",
  "custom",
  "computer_use_preview",
  "local_shell",
  "apply_patch",
]);
const clientGeminiTools = new Set([
  "functionDeclarations",
  "function_declarations",
  "computerUse",
  "computer_use",
]);
const standardServiceTiers = new Set(["auto", "default"]);
const standardGeminiServiceTiers = new Set([
  "standard",
  "STANDARD",
  "unspecified",
  "UNSPECIFIED",
  "auto",
  "default",
]);

export class MeteredRequestError extends ModelError {
  constructor(code: "billing_ceiling" | "unmetered_context" | "unmetered_tool", message: string) {
    super(422, code, message);
  }
}

export type HostedToolLimits = {
  perDimension: Partial<Record<HostedToolDimension, number>>;
  total?: number;
};

export type MeteredRequestSignals = {
  serviceTier?: string;
  hasInvalidServiceTier: boolean;
  hostedTools: Set<HostedToolDimension>;
  hostedToolLimits?: HostedToolLimits;
  hasUnknownServerTool: boolean;
  attrs?: Record<string, AttrValue>;
  pricedAttributes?: Record<string, string>;
};

export function hostedToolCallLimit(
  limits: HostedToolLimits | undefined,
  dimension: HostedToolDimension,
): number | undefined {
  const perDimension = limits?.perDimension[dimension];
  const total = limits?.total;
  return perDimension === undefined || total === undefined
    ? (perDimension ?? total)
    : Math.min(perDimension, total);
}

function classifyHostedTool(
  value: unknown,
  operation: Operation,
): HostedToolDimension | "client" | "unknown" {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "unknown";
  const tool = value as Record<string, unknown>;
  if (!isConversationalOperation(operation)) return "unknown";
  const hosted = hostedToolDimension(tool, operation);
  if (hosted) return hosted;
  if (operation === "gemini") {
    const keys = Object.keys(tool);
    return keys.length > 0 && keys.every((key) => clientGeminiTools.has(key))
      ? "client"
      : "unknown";
  }
  if (operation === "chat")
    return tool.type === "function" || tool.type === "custom" ? "client" : "unknown";
  if (operation === "messages")
    return tool.type === undefined || clientMessageTools.test(String(tool.type))
      ? "client"
      : "unknown";
  if (isResponsesNamespace(tool) || isClientToolSearch(tool)) return "client";
  if (tool.type === "shell")
    return optionalObject(tool.environment).type === "local" ? "client" : "unknown";
  return clientResponseTools.has(String(tool.type)) ? "client" : "unknown";
}

function optionalToolCallLimit(value: unknown): number | undefined {
  if (!hasValue(value)) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new MeteredRequestError("billing_ceiling", "Invalid hosted tool call limit");
  }
  return value;
}

function messagePricingAttributes(
  body: Record<string, unknown>,
): Record<string, string> | undefined {
  const attributes: Record<string, string> = {};
  for (const [field, baseline] of [
    ["speed", "standard"],
    ["inference_geo", "global"],
  ] as const) {
    const value = body[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value))
      throw new MeteredRequestError("billing_ceiling", `Invalid ${field} pricing option`);
    if (value.toLowerCase() !== baseline) attributes[field] = value.toLowerCase();
  }
  return Object.keys(attributes).length ? attributes : undefined;
}

export function inspectMeteredRequestSignals(
  body: Record<string, unknown>,
  operation: Operation,
): MeteredRequestSignals {
  const allowedServiceTiers =
    operation === "gemini" ? standardGeminiServiceTiers : standardServiceTiers;
  const serviceTierValues =
    operation === "gemini" ? [body.service_tier, body.serviceTier] : [body.service_tier];
  let serviceTier: string | undefined;
  let hasInvalidServiceTier = false;
  let hasStandardServiceTier = false;
  for (const tier of serviceTierValues) {
    if (!hasValue(tier)) continue;
    if (typeof tier !== "string") {
      hasInvalidServiceTier = true;
      break;
    }
    if (allowedServiceTiers.has(tier) || (operation === "messages" && tier === "standard_only")) {
      hasStandardServiceTier = true;
      continue;
    }
    const normalized = tier.trim().toLowerCase();
    if (!normalized || (serviceTier !== undefined && serviceTier !== normalized)) {
      hasInvalidServiceTier = true;
      break;
    }
    serviceTier = normalized;
  }
  hasInvalidServiceTier ||= hasStandardServiceTier && serviceTier !== undefined;

  const hostedTools = new Set<HostedToolDimension>();
  const toolsDisabled =
    operation === "gemini"
      ? false
      : operation === "messages"
        ? optionalObject(body.tool_choice).type === "none"
        : body.tool_choice === "none";
  const maxUses = new Map<HostedToolDimension, number>();
  const uncapped = new Set<HostedToolDimension>();
  let hasUnknownServerTool = false;
  if (hasValue(body.web_search_options)) {
    hostedTools.add("web_search_calls");
  }
  const toolLists =
    operation === "responses" ? responsesToolLists(body) : hasValue(body.tools) ? [body.tools] : [];
  for (const tools of toolLists) {
    if (!Array.isArray(tools)) {
      hasUnknownServerTool = true;
      break;
    } else {
      for (const tool of tools) {
        const classified = classifyHostedTool(tool, operation);
        if (classified === "unknown") {
          hasUnknownServerTool = true;
          break;
        }
        if (classified !== "client" && !toolsDisabled) {
          hostedTools.add(classified);
          if (operation === "messages") {
            const limit = optionalToolCallLimit(optionalObject(tool).max_uses);
            if (limit === undefined || classified === "mcp_calls") uncapped.add(classified);
            else maxUses.set(classified, (maxUses.get(classified) ?? 0) + limit);
          }
        }
      }
    }
  }

  if (operation === "messages" && hasValue(body.mcp_servers)) {
    if (!Array.isArray(body.mcp_servers)) hasUnknownServerTool = true;
    else if (body.mcp_servers.length > 0 && !toolsDisabled) hostedTools.add("mcp_calls");
  }

  const declaredTotal =
    operation === "responses" && hostedTools.size > 0
      ? optionalToolCallLimit(body.max_tool_calls)
      : undefined;
  const total = hostedTools.has("mcp_calls") ? undefined : declaredTotal;
  for (const dimension of uncapped) maxUses.delete(dimension);
  const hostedToolLimits =
    maxUses.size > 0 || total !== undefined
      ? {
          perDimension: Object.fromEntries(maxUses),
          ...(total !== undefined ? { total } : {}),
        }
      : undefined;

  const attrs: Record<string, AttrValue> = {};
  const pricedAttributes = operation === "messages" ? messagePricingAttributes(body) : undefined;
  if (pricedAttributes) Object.assign(attrs, pricedAttributes);
  const copyStringAttr = (key: string, source: Record<string, unknown> = body) => {
    const val = source[key];
    if (typeof val === "string" && val.length > 0 && val.length <= 120) {
      attrs[key] = val;
    }
  };
  const copyBoolAttr = (key: string, source: Record<string, unknown> = body) => {
    const val = source[key];
    if (typeof val === "boolean") attrs[key] = val;
  };

  if (isImageOperation(operation)) {
    copyStringAttr("size");
    copyStringAttr("quality");
    copyStringAttr("background");
    copyStringAttr("style");
  } else if (operation === "videos") {
    copyStringAttr("resolution");
    copyStringAttr("size");
    copyStringAttr("quality");
    copyStringAttr("mode");
    copyStringAttr("aspect_ratio");
    copyBoolAttr("has_audio");
  } else if (
    operation === "speech" ||
    operation === "transcription" ||
    operation === "translation"
  ) {
    copyStringAttr("response_format");
    copyStringAttr("voice");
  } else if (isConversationalOperation(operation)) {
    if (
      typeof body.reasoning_effort === "string" &&
      body.reasoning_effort.length > 0 &&
      body.reasoning_effort.length <= 120
    ) {
      attrs.reasoning_effort = body.reasoning_effort;
    } else {
      const reasoningObj = optionalObject(body.reasoning);
      if (
        typeof reasoningObj.effort === "string" &&
        reasoningObj.effort.length > 0 &&
        reasoningObj.effort.length <= 120
      ) {
        attrs.reasoning_effort = reasoningObj.effort;
      }
    }
    const thinking = optionalObject(body.thinking);
    if (thinking.type === "enabled" || thinking.type === "adaptive") {
      attrs.thinking_mode = true;
    }
  }

  return {
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    hasInvalidServiceTier,
    hostedTools,
    ...(hostedToolLimits ? { hostedToolLimits } : {}),
    hasUnknownServerTool,
    ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
    ...(pricedAttributes && { pricedAttributes }),
  };
}
