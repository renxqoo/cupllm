import type { RequestDecodeContext } from "../ir/request-codec.ts";
import { effortFromBudget } from "./reasoning.ts";
import { numberLiteral } from "../wire/json.ts";
import { object } from "../../values/errors.ts";

export function encodeThinkingBlock(part: {
  text: string;
  signature?: string | undefined;
  redacted?: string | undefined;
}): Record<string, unknown> {
  return part.redacted
    ? { type: "redacted_thinking", data: part.redacted }
    : {
        type: "thinking",
        thinking: part.text,
        ...(part.signature ? { signature: part.signature } : {}),
      };
}

export function decodeAnthropicThinking(
  body: Record<string, unknown>,
  ctx: RequestDecodeContext,
): void {
  const { mode, recordDrop, lossy, unsupported, onlyKeys, options, result } = ctx;
  if (body.output_config !== undefined && body.output_config !== null) {
    const outputConfig = object(body.output_config);
    if (outputConfig.effort !== undefined && outputConfig.effort !== null) {
      if (typeof outputConfig.effort !== "string" || outputConfig.effort.trim().length === 0) {
        unsupported("output_config.effort");
      }
      result.reasoningEffort = outputConfig.effort as string;
      result.reasoningEffortField = "output_config.effort";
    }
  }
  if (body.thinking === undefined || body.thinking === null) return;
  const thinking = object(body.thinking);
  if (thinking.type === "disabled") {
    onlyKeys(thinking, ["type"], "thinking");
    if (result.reasoningEffort !== undefined && result.reasoningEffort !== "none") {
      lossy("output_config.effort", "thinking");
    }
    result.reasoningEffort = "none";
    result.reasoningEffortField = "thinking";
  } else if (thinking.type === "adaptive" || thinking.type === "enabled") {
    onlyKeys(
      thinking,
      thinking.type === "enabled" ? ["type", "budget_tokens", "display"] : ["type", "display"],
      "thinking",
    );
    if (result.reasoningEffort === "none") {
      unsupported("thinking");
    }
    const display = thinking.display;
    if (display === "summarized" || display === "omitted") {
      result.thinkingDisplay = display;
    } else if (display !== undefined && display !== null) {
      unsupported("thinking.display");
    }
    const budget = thinking.budget_tokens;
    if (thinking.type === "enabled") {
      if (
        options.thinkingWithEffort &&
        budget === undefined &&
        display === undefined &&
        result.reasoningEffort !== undefined
      ) {
        if (options.thinkingWithEffort.prefixReasoningHistory) result.prefixReasoningHistory = true;
      } else {
        if (
          typeof budget !== "number" ||
          !Number.isSafeInteger(budget) ||
          budget <= 0 ||
          numberLiteral(thinking, "budget_tokens") !== undefined
        ) {
          unsupported("thinking.budget_tokens");
        }
        if (mode !== "compat") unsupported("thinking.budget_tokens");
        recordDrop("thinking.budget_tokens");
      }
    } else if (budget !== undefined) {
      unsupported("thinking.budget_tokens");
    }
    if (thinking.type === "adaptive") {
      result.adaptiveThinking = true;
    } else if (result.reasoningEffort === undefined) {
      const numericBudget = budget as number;
      result.reasoningEffort = effortFromBudget(numericBudget);
      result.reasoningEffortField = "thinking";
    }
  } else {
    unsupported("thinking");
  }
}
